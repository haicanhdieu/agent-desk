import { expect, test, type Locator, type Page } from '@playwright/test';
import { projectConnectionItems } from '../../src/mocks/dto/connections';
import { ids } from '../../src/mocks/dto/ids';
import { triggerSideFixtures } from '../../src/mocks/dto/projects';
import { userMappingFixtures } from '../../src/mocks/dto/userMappings';
import {
  INVOICER_API,
  ORG,
  answerJson,
  answerRequest,
  seedLists,
  seedShell,
  setProjectConnectionsScenario,
  setUninstalledProvider,
} from './mock';
import { closeSelect, expectMode, openSelect, paneSelect, pickOption } from '../select';

/*
 * The Repository and Board blocks of the project's Sources page, and the Edit pane of each side, mocked
 * (BR-6, BR-8 to BR-20, BR-23, BR-32, BR-42, BR-43, BR-46, BR-47, BR-48, BR-50, BR-51, BR-52, BR-53). The mock API
 * holds the state of one page load, so a case that changes a side stays on the page (a reload starts the scenario
 * again). The scenarios are in src/mocks/msw/connections.ts: `repository-only`, `board-only`, `same-connection`,
 * `github-and-jira`, `plugin-without-repositories`, `repository-needs-reconnect`, `board-needs-reconnect`,
 * `webhook-ready`, `webhook-not-ready`, `gitlab-bot` and `no-plugin`; the shell scenario `webhookMissing`
 * (src/mocks/msw/shellScenarios.ts) covers a saved Webhook that is not ready. A project with runs in progress is seeded
 * with `statuses: { running: n }`, so the mock API refuses the change itself, as the API does.
 */
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const BASE = `/o/${ORG}/p/${INVOICER_API}`;
const REPO_BOARD = `${BASE}/desk/sources`;
const items = projectConnectionItems;

const GITHUB = { ...items.githubBoth, capabilities: { code: true, board: true } };

/** The project has finished runs only, so nothing is in progress (BR-20). */
const NO_RUNS_IN_PROGRESS = { runs: { total: 3 } };
/** The project has `n` runs in progress. */
const runsInProgress = (n: number) => ({ runs: { total: n + 2, statuses: { running: n } } });

const refusal = (n: number) => `${n} runs are still in progress. Wait for them to finish or stop them, then try again.`;
const BOARD_OPTIONAL = 'Optional. Choose one if jobs are described somewhere else, like Jira or Trello.';
const REPOSITORY_REQUIRED = 'Runs need a repository. Every run starts from a checkout of it.';

/** The first save is refused for runs in progress (the API's 409), the next goes on to the mock API. */
const refuseOnce = (page: Page, n: number) =>
  answerRequest(page, {
    method: 'PATCH',
    path: `/api/projects/${INVOICER_API}$`,
    times: 1,
    problem: {
      status: 409,
      title: 'Runs in progress',
      type: 'https://agentdesk.dev/problems/runs-in-progress',
      detail: refusal(n),
      runsInProgress: n,
    },
  });

type Scenario = Parameters<typeof setProjectConnectionsScenario>[1];
type Side = 'Repository' | 'Board';

const panel = (page: Page): Locator => page.getByRole('region', { name: 'Sources', exact: true });
const block = (page: Page, side: Side): Locator => page.getByRole('region', { name: `${side} settings`, exact: true });
const pane = (page: Page, side: Side): Locator =>
  page.getByRole('complementary', { name: `Edit ${side.toLowerCase()}` });
const connectionSelect = (edit: Locator): Locator => edit.getByLabel('Connection', { exact: true });
const saveButton = (edit: Locator, side: Side): Locator =>
  edit.getByRole('button', { name: `Save ${side.toLowerCase()}` });

async function open(page: Page, scenario: Scenario, lists: Parameters<typeof seedLists>[1] = NO_RUNS_IN_PROGRESS) {
  await setProjectConnectionsScenario(page, scenario);
  await seedLists(page, lists);
  await page.goto(REPO_BOARD);
  await expect(block(page, 'Repository')).toBeVisible();
  await expect(block(page, 'Board')).toBeVisible();
}

/** Opens the Edit pane of a side that has a choice. */
async function edit(page: Page, side: Side): Promise<Locator> {
  await block(page, side)
    .getByRole('button', { name: `Edit ${side.toLowerCase()}` })
    .click();
  const opened = pane(page, side);
  await expect(opened).toBeVisible();
  return opened;
}

/** Opens the Edit pane of a side with nothing chosen. */
async function choose(page: Page, side: Side): Promise<Locator> {
  await block(page, side)
    .getByRole('button', { name: `Choose ${side.toLowerCase()}` })
    .click();
  const opened = pane(page, side);
  await expect(opened).toBeVisible();
  return opened;
}

/** The pane of a set side, with another repository or board of the same connection picked from the list. */
async function change(page: Page, side: Side, path: string): Promise<Locator> {
  const opened = await edit(page, side);
  await pickOption(opened, side, path);
  return opened;
}

/** "Remove from project" in the side's pane, up to its confirm. */
async function askRemove(page: Page, side: Side): Promise<Locator> {
  const opened = await edit(page, side);
  await opened.getByRole('button', { name: 'Remove from project' }).click();
  const dialog = page.getByRole('dialog', { name: `Remove the ${side.toLowerCase()} from this project?` });
  await expect(dialog).toBeVisible();
  return dialog;
}

async function remove(page: Page, side: Side): Promise<void> {
  const dialog = await askRemove(page, side);
  await dialog.getByRole('button', { name: 'Remove', exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(pane(page, side)).toHaveCount(0);
}

/** Every PATCH of the project that leaves the page, as its parsed body. */
function patchesOf(page: Page): unknown[] {
  const sent: unknown[] = [];
  page.on('request', (req) => {
    if (req.method() === 'PATCH' && new URL(req.url()).pathname === `/api/projects/${INVOICER_API}`)
      sent.push(req.postDataJSON());
  });
  return sent;
}

const repo = (repoPath: string) => ({
  repoPath,
  private: true,
  defaultBranch: 'main',
  triggerModes: ['polling'],
  webhookReason: null,
});
const boardOf = (path: string, name: string) => ({
  path,
  name,
  openTickets: 3,
  triggerModes: ['polling'],
  webhookReason: null,
});

/** Two working GitHub connections, each with its own repositories and boards (no change is saved from them). */
async function twoPlugins(page: Page): Promise<void> {
  const first = { ...GITHUB, id: items.githubBoth.id, accountName: 'first-org' };
  const second = { ...GITHUB, id: items.githubRepositoryOnly.id, accountName: 'second-org' };
  const api = `/api/projects/${INVOICER_API}/connections`;
  await setProjectConnectionsScenario(page, 'no-plugin');
  await answerJson(page, [
    { path: `${api}$`, body: [first, second] },
    { path: `${api}/${first.id}/repos$`, body: [repo('first-org/api'), repo('first-org/web')] },
    { path: `${api}/${second.id}/repos$`, body: [repo('second-org/infra')] },
    { path: `${api}/${first.id}/boards$`, body: [boardOf('first-org/board', 'First board')] },
    { path: `${api}/${second.id}/boards$`, body: [boardOf('second-org/board', 'Second board')] },
  ]);
  await seedLists(page, NO_RUNS_IN_PROGRESS);
  await page.goto(REPO_BOARD);
  await expect(block(page, 'Repository').getByText(REPOSITORY_REQUIRED)).toBeVisible();
}

test.describe('BR-6: each side shows its own state', () => {
  test('TC-6.1: with no connected plugin both blocks say to connect one first, with Open Connections', async ({
    page,
  }) => {
    await open(page, 'no-plugin');

    for (const [side, text] of [
      ['Repository', 'Connect a repository plugin first.'],
      ['Board', 'Connect a board plugin first.'],
    ] as const) {
      await expect(block(page, side).getByText(text)).toBeVisible();
      await expect(block(page, side).getByRole('link', { name: 'Open Connections' })).toBeVisible();
    }
  });

  test('TC-6.2: plugins connected and neither side set shows both not-set texts, each with its Choose button', async ({
    page,
  }) => {
    await open(page, 'plugin-without-repositories');

    await expect(block(page, 'Repository').getByText(REPOSITORY_REQUIRED)).toBeVisible();
    await expect(block(page, 'Board').getByText(BOARD_OPTIONAL)).toBeVisible();
    await expect(block(page, 'Repository').getByRole('button', { name: 'Choose repository' })).toBeVisible();
    await expect(block(page, 'Board').getByRole('button', { name: 'Choose board' })).toBeVisible();
  });

  test('TC-6.3: a repository with no board shows the repository and its trigger mode in Repository only', async ({
    page,
  }) => {
    await open(page, 'repository-only');

    const repository = block(page, 'Repository');
    await expect(repository).toContainText('GitHub · harbor-labs');
    await expect(repository).toContainText('harbor-labs/invoicer-api');
    await expect(repository.getByRole('button', { name: 'Edit repository' })).toBeVisible();
    await expect(repository.getByText('Trigger mode for issue and pull request comments')).toBeVisible();
    await expect(block(page, 'Board').getByText(BOARD_OPTIONAL)).toBeVisible();
    await expect(block(page, 'Board').getByText(/Trigger mode/)).toHaveCount(0);
  });

  test('TC-6.4: a board with no repository shows the board and its trigger mode in Board only', async ({ page }) => {
    await open(page, 'github-and-jira');
    // GitHub (a repository plugin) stays connected, so the empty Repository reads "not set", not "connect first".
    await remove(page, 'Repository');

    await expect(block(page, 'Repository').getByText(REPOSITORY_REQUIRED)).toBeVisible();
    const board = block(page, 'Board');
    await expect(board).toContainText('Jira');
    await expect(board).toContainText('Acme product board');
    await expect(board.getByText('Trigger mode for ticket comments')).toBeVisible();
    await expect(block(page, 'Repository').getByText(/Trigger mode/)).toHaveCount(0);
  });

  test('TC-6.5: one connection for both sides shows the same plugin and account in both', async ({ page }) => {
    await open(page, 'same-connection');

    for (const side of ['Repository', 'Board'] as const) {
      await expect(block(page, side)).toContainText('GitHub · harbor-labs');
    }
  });

  test('TC-6.6: a GitHub repository and a Jira board show each its own plugin, account and path', async ({ page }) => {
    await open(page, 'github-and-jira');

    await expect(block(page, 'Repository')).toContainText('GitHub');
    await expect(block(page, 'Repository')).toContainText('harbor-labs/invoicer-api');
    await expect(block(page, 'Board')).toContainText('Jira');
    await expect(block(page, 'Board')).toContainText('Acme product board');
  });

  test('TC-6.7: a repository connection that needs reconnect shows so, and the working board shows Connected', async ({
    page,
  }) => {
    await open(page, 'repository-needs-reconnect');

    await expect(block(page, 'Repository')).toContainText('Needs reconnect');
    await expect(block(page, 'Board')).toContainText('Connected');
    await expect(block(page, 'Board')).not.toContainText('Needs reconnect');
  });

  test('TC-6.8: the webhook warning shows only on a side on Webhook', async ({ page }) => {
    await open(page, 'webhook-not-ready');
    const warning = 'Webhook is not set up for GitHub yet.';
    for (const side of ['Repository', 'Board'] as const) {
      await expect(block(page, side).getByText(warning)).toBeVisible();
    }

    await block(page, 'Repository').getByRole('button', { name: 'Use Polling, every 10 min' }).click();

    await expect(block(page, 'Repository').getByText(warning)).toHaveCount(0);
    await expect(block(page, 'Board').getByText(warning)).toBeVisible();
  });
});

test.describe('BR-17: the pane offers only the plugins of the side type', () => {
  test('TC-17.1: Repository offers the both-type plugin only; Board offers it and the board-only plugin', async ({
    page,
  }) => {
    await open(page, 'github-and-jira');

    const repository = await edit(page, 'Repository');
    await expect(connectionSelect(repository).locator('option')).toHaveCount(1);
    await expect(connectionSelect(repository).locator('option')).toContainText(['GitHub']);
    await repository.getByRole('button', { name: 'Cancel' }).click();

    const options = connectionSelect(await edit(page, 'Board')).locator('option');
    await expect(options).toHaveCount(2);
    await expect(options.filter({ hasText: 'GitHub' })).toHaveCount(1);
    await expect(options.filter({ hasText: 'Jira' })).toHaveCount(1);
  });

  test('TC-17.2: with only a board-only plugin Repository says to connect one and offers no choice; Board offers it', async ({
    page,
  }) => {
    await open(page, 'board-only');

    const repository = block(page, 'Repository');
    await expect(repository.getByText('Connect a repository plugin first.')).toBeVisible();
    await expect(repository.getByRole('button', { name: /Choose|Edit/ })).toHaveCount(0);
    const board = await edit(page, 'Board');
    await expect(connectionSelect(board).locator('option').filter({ hasText: 'Jira' })).toHaveCount(1);
  });
});

test.describe('#672: the board block', () => {
  test('#672: keeps the stored board name when the board list cannot be read', async ({ page }) => {
    await answerJson(page, [
      { path: `/connections/${items.jiraBoardOnly.id}/boards$`, status: 502, body: { title: 'Bad gateway' } },
    ]);
    await open(page, 'github-and-jira');
    await expect(block(page, 'Board')).toContainText('Acme product board');
  });
});

test.describe('BR-18: switching the board', () => {
  test('TC-18.1: another board of the same connection shows after Save board', async ({ page }) => {
    await open(page, 'same-connection');
    const opened = await change(page, 'Board', 'invoicer-web issues');
    await saveButton(opened, 'Board').click();

    await expect(pane(page, 'Board')).toHaveCount(0);
    const board = block(page, 'Board');
    await expect(board.getByText('invoicer-web issues', { exact: true })).toBeVisible();
    await expect(board).toContainText('GitHub · harbor-labs');
  });

  test('TC-18.2: a board of another connection shows its plugin, account and board after Save board', async ({
    page,
  }) => {
    await open(page, 'github-and-jira');
    const opened = await edit(page, 'Board');
    await connectionSelect(opened).selectOption(items.githubRepositoryOnly.id);
    await pickOption(opened, 'Board', 'invoicer-web issues');
    await saveButton(opened, 'Board').click();

    const board = block(page, 'Board');
    await expect(board.getByText('invoicer-web issues', { exact: true })).toBeVisible();
    await expect(board).toContainText('GitHub');
    await expect(board).not.toContainText('Jira');
  });
});

test.describe('BR-19: switching the repository', () => {
  test('TC-19.1: another repository of the connection shows after Save repository', async ({ page }) => {
    await open(page, 'same-connection');
    const opened = await change(page, 'Repository', 'harbor-labs/invoicer-web');
    await saveButton(opened, 'Repository').click();

    await expect(pane(page, 'Repository')).toHaveCount(0);
    await expect(block(page, 'Repository').getByText('harbor-labs/invoicer-web')).toBeVisible();
  });
});

test.describe('BR-15: one Save of the pane', () => {
  test('a new board and a new trigger mode go in one request', async ({ page }) => {
    const sent = patchesOf(page);
    await open(page, 'webhook-ready');
    const opened = await change(page, 'Board', 'invoicer-web issues');
    await pickOption(opened, 'Trigger mode', 'Polling');
    expect(sent).toHaveLength(0);

    await saveButton(opened, 'Board').click();

    await expect(pane(page, 'Board')).toHaveCount(0);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      board: { connectionId: items.githubBoth.id, path: 'harbor-labs/invoicer-web' },
      triggerMode: 'polling',
    });
  });

  test('BR-13: while a save is in flight Save and Cancel are off, and one request goes', async ({ page }) => {
    const sent = patchesOf(page);
    await answerRequest(page, { method: 'PATCH', path: `/api/projects/${INVOICER_API}$`, times: 1, hold: true });
    await open(page, 'webhook-ready');
    const opened = await edit(page, 'Board');
    await pickOption(opened, 'Trigger mode', 'Polling');
    await saveButton(opened, 'Board').click();

    await expect(opened.getByRole('button', { name: 'Saving…' })).toBeDisabled();
    await expect(opened.getByRole('button', { name: 'Cancel' })).toBeDisabled();

    await page.evaluate(() => (window as unknown as { __releaseHeldRequest(): void }).__releaseHeldRequest());
    await expect(pane(page, 'Board')).toHaveCount(0);
    expect(sent).toHaveLength(1);
  });
});

test.describe('BR-16: leaving the pane with unsaved picks asks first', () => {
  test('leaving for Limits while a save is in flight asks nothing and goes on once it is saved', async ({ page }) => {
    await answerRequest(page, { method: 'PATCH', path: `/api/projects/${INVOICER_API}$`, times: 1, hold: true });
    await open(page, 'webhook-ready');
    const opened = await edit(page, 'Board');
    await pickOption(opened, 'Trigger mode', 'Polling');
    await saveButton(opened, 'Board').click();
    await expect(opened.getByRole('button', { name: 'Saving…' })).toBeDisabled();

    await page.getByRole('navigation', { name: 'Project menu' }).getByRole('link', { name: 'Limits' }).click();
    await expect(page.getByRole('dialog', { name: 'Discard changes?' })).toHaveCount(0);
    await expect(page).toHaveURL(/\/desk\/sources$/);

    await page.evaluate(() => (window as unknown as { __releaseHeldRequest(): void }).__releaseHeldRequest());
    await expect(page).toHaveURL(/\/desk\/limits$/);
    await expect(page.getByRole('dialog', { name: 'Discard changes?' })).toHaveCount(0);
  });

  test('leaving for Limits while a save is in flight asks once it fails, and Keep editing keeps the pick', async ({
    page,
  }) => {
    await answerRequest(page, {
      method: 'PATCH',
      path: `/api/projects/${INVOICER_API}$`,
      times: 1,
      hold: true,
      problem: { status: 500, title: 'Internal server error' },
    });
    await open(page, 'webhook-ready');
    const opened = await edit(page, 'Board');
    await pickOption(opened, 'Trigger mode', 'Polling');
    await saveButton(opened, 'Board').click();
    await expect(opened.getByRole('button', { name: 'Saving…' })).toBeDisabled();

    await page.getByRole('navigation', { name: 'Project menu' }).getByRole('link', { name: 'Limits' }).click();
    const dialog = page.getByRole('dialog', { name: 'Discard changes?' });
    await expect(dialog).toHaveCount(0);

    await page.evaluate(() => (window as unknown as { __releaseHeldRequest(): void }).__releaseHeldRequest());
    await dialog.getByRole('button', { name: 'Keep editing' }).click();

    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(/\/desk\/sources$/);
    await expect(opened.getByRole('button', { name: /^Trigger mode/ })).toContainText('Polling');
    await expect(saveButton(opened, 'Board')).toBeEnabled();
  });

  test('Escape on a clean pane closes it and focus goes back to Edit', async ({ page }) => {
    await open(page, 'same-connection');
    await edit(page, 'Repository');

    await page.keyboard.press('Escape');

    await expect(pane(page, 'Repository')).toHaveCount(0);
    await expect(page.getByRole('dialog', { name: 'Discard changes?' })).toHaveCount(0);
    await expect(block(page, 'Repository').getByRole('button', { name: 'Edit repository' })).toBeFocused();
  });

  test('Escape with unsaved picks asks; Keep editing keeps them, Discard drops them and saves nothing', async ({
    page,
  }) => {
    const sent = patchesOf(page);
    await open(page, 'same-connection');
    const opened = await change(page, 'Repository', 'harbor-labs/invoicer-web');
    const picked = paneSelect(opened, 'Repository');
    const dialog = page.getByRole('dialog', { name: 'Discard changes?' });

    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Keep editing' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(picked).toContainText('harbor-labs/invoicer-web');

    await opened.getByRole('button', { name: 'Cancel' }).click();
    await dialog.getByRole('button', { name: 'Discard' }).click();

    await expect(pane(page, 'Repository')).toHaveCount(0);
    await expect(block(page, 'Repository').getByText('harbor-labs/invoicer-api')).toBeVisible();
    expect(sent).toHaveLength(0);
  });
});

test.describe('BR-20: a switch or Remove is refused while runs are in progress', () => {
  test('TC-20.1: a refused repository switch shows the Banner, keeps the pane and its choice, and Save stays on', async ({
    page,
  }) => {
    await open(page, 'same-connection', runsInProgress(2));
    const opened = await change(page, 'Repository', 'harbor-labs/invoicer-web');
    await saveButton(opened, 'Repository').click();

    await expect(opened.getByText(refusal(2))).toBeVisible();
    await expect(opened.getByRole('link', { name: 'View runs in progress' })).toBeVisible();
    await expect(paneSelect(opened, 'Repository')).toContainText('harbor-labs/invoicer-web');
    await expect(saveButton(opened, 'Repository')).toBeEnabled();
  });

  test('TC-20.2: a refused board switch shows the Banner in the Board pane and keeps it open', async ({ page }) => {
    await open(page, 'same-connection', runsInProgress(1));
    const opened = await change(page, 'Board', 'invoicer-web issues');
    await saveButton(opened, 'Board').click();

    await expect(opened.getByText(refusal(1))).toBeVisible();
    await expect(paneSelect(opened, 'Board')).toContainText('invoicer-web issues');
    await expect(block(page, 'Repository').getByText(/runs are still in progress/)).toHaveCount(0);
  });

  test('TC-20.3: a refused Remove shows the Banner inside the confirm, which stays, and the side stays set', async ({
    page,
  }) => {
    await open(page, 'same-connection', runsInProgress(2));
    const dialog = await askRemove(page, 'Repository');
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();

    await expect(dialog.getByText(refusal(2))).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(block(page, 'Repository')).toContainText('harbor-labs/invoicer-api');
  });

  test('TC-20.5: after a refused switch, Save again succeeds, shows the new repository and the Banner is gone', async ({
    page,
  }) => {
    await refuseOnce(page, 2);
    await open(page, 'same-connection');
    const opened = await change(page, 'Repository', 'harbor-labs/invoicer-web');
    await saveButton(opened, 'Repository').click();
    await expect(opened.getByText(refusal(2))).toBeVisible();

    await saveButton(opened, 'Repository').click();

    await expect(pane(page, 'Repository')).toHaveCount(0);
    await expect(page.getByText(refusal(2))).toHaveCount(0);
    await expect(block(page, 'Repository')).toContainText('harbor-labs/invoicer-web');
  });
});

test.describe('BR-32: leaving a webhook says what happens to it', () => {
  test('TC-32.1: a webhook the other side uses is kept; the last one is said to be deleted by hand', async ({
    page,
  }) => {
    await open(page, 'webhook-ready');

    const repository = await edit(page, 'Repository');
    await pickOption(repository, 'Trigger mode', 'Polling');
    await expect(repository.getByText('Keep the webhook at GitHub, because the board still uses it.')).toBeVisible();
    await saveButton(repository, 'Repository').click();
    await expect(pane(page, 'Repository')).toHaveCount(0);

    const board = await edit(page, 'Board');
    await pickOption(board, 'Trigger mode', 'Polling');
    await expect(
      board.getByText("Agent Desk cannot remove old webhooks at GitHub. Delete the old webhook in GitHub's settings."),
    ).toBeVisible();
  });
});

test.describe('BR-8: a connection that is not ready turns Webhook off on both sides', () => {
  test('BR-8: each pane shows Webhook off with Set up webhook, and Polling checked', async ({ page }) => {
    // GitLab's webhook is set up by hand: both sides poll and neither is ready.
    await open(page, 'gitlab-bot');

    for (const side of ['Repository', 'Board'] as const) {
      const opened = await edit(page, side);
      await expectMode(opened, 'Webhook', 'disabled');
      await expectMode(opened, 'Polling', 'enabled');
      await expect(paneSelect(opened, 'Trigger mode')).toContainText('Polling');
      await expect(opened.getByText('Not set up for GitLab yet.')).toBeVisible();
      await expect(opened.getByRole('button', { name: 'Set up webhook' })).toBeVisible();
      await opened.getByRole('button', { name: 'Cancel' }).click();
    }
  });

  test('BR-8: another polling interval can be saved while Webhook stays off', async ({ page }) => {
    await open(page, 'gitlab-bot');
    const opened = await edit(page, 'Board');
    await opened.getByLabel('Check every').selectOption('30 min');
    await saveButton(opened, 'Board').click();

    await expect(block(page, 'Board').getByText('Polling every 30 min')).toBeVisible();
  });

  test('BR-9: Set up webhook opens the setup, and Escape closes the setup only', async ({ page }) => {
    await open(page, 'gitlab-bot');
    const opened = await edit(page, 'Board');
    await opened.getByRole('button', { name: 'Set up webhook' }).click();
    await expect(page.getByRole('dialog')).toBeVisible();

    await page.keyboard.press('Escape');

    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(opened).toBeVisible();
  });
});

test.describe('#772: No automatic trigger', () => {
  const HELP = 'Disable automatic webhook and polling triggers. Runs can still be started by scheduled spawners.';

  test('#772: each side can be saved with no automatic trigger, shown with its helper text', async ({ page }) => {
    await open(page, 'webhook-ready');
    for (const side of ['Repository', 'Board'] as const) {
      const opened = await edit(page, side);
      const modes = await openSelect(opened, 'Trigger mode');
      await expect(modes.getByRole('radio', { name: 'No automatic trigger' })).toHaveAccessibleDescription(HELP);
      await pickOption(opened, 'Trigger mode', 'No automatic trigger');
      await expect(opened.getByLabel('Check every')).toHaveCount(0);
      await saveButton(opened, side).click();

      await expect(pane(page, side)).toHaveCount(0);
      await expect(block(page, side).getByText('No automatic trigger', { exact: true })).toBeVisible();
      await expect(block(page, side).getByRole('button', { name: 'Check now' })).toHaveCount(0);
      // The source stays configured.
      await expect(block(page, side).getByRole('button', { name: `Edit ${side.toLowerCase()}` })).toBeVisible();
      const reopened = await edit(page, side);
      await expect(paneSelect(reopened, 'Trigger mode')).toContainText('No automatic trigger');
      await reopened.getByRole('button', { name: 'Cancel' }).click();
    }
  });

  test('#772: a side turned off drops the nobody-matched warning and says a ticket reply is ignored', async ({
    page,
  }) => {
    const warning = 'Nobody at GitHub is matched yet.';
    const replyNote = 'A /reply on the ticket is ignored here. Answer a waiting run in its terminal.';
    await open(page, 'repository-only');
    await expect(block(page, 'Repository').getByText(warning)).toBeVisible();
    const opened = await edit(page, 'Repository');
    await expect(opened.getByText(replyNote)).toHaveCount(0);
    await pickOption(opened, 'Trigger mode', 'No automatic trigger');
    await expect(opened.getByText(replyNote)).toBeVisible();
    await saveButton(opened, 'Repository').click();

    await expect(pane(page, 'Repository')).toHaveCount(0);
    await expect(block(page, 'Repository').getByText('No automatic trigger', { exact: true })).toBeVisible();
    await expect(block(page, 'Repository').getByText(warning)).toHaveCount(0);
  });

  test('#772: a connection with no webhook set up still offers no automatic trigger', async ({ page }) => {
    await open(page, 'gitlab-bot');
    for (const side of ['Repository', 'Board'] as const) {
      const opened = await edit(page, side);
      await expectMode(opened, 'No automatic trigger', 'enabled');
      await opened.getByRole('button', { name: 'Cancel' }).click();
    }
  });

  test('#772: a repository-only project with no automatic trigger says so in the side menu', async ({ page }) => {
    await open(page, 'repository-only');
    const opened = await edit(page, 'Repository');
    await pickOption(opened, 'Trigger mode', 'No automatic trigger');
    await saveButton(opened, 'Repository').click();

    // The side menu's dot for the repository carries the project's status as its title.
    await expect(
      page.getByRole('img', { name: 'Connected' }).and(page.getByTitle('No automatic trigger')),
    ).toBeVisible();
  });

  test('#772: no automatic trigger stays picked on a connection that cannot take Webhook', async ({ page }) => {
    // Jira cannot take Webhook yet, so picking it in the pane picks Polling over Webhook.
    await answerJson(page, [
      { path: `/api/projects/${INVOICER_API}/connections$`, body: [GITHUB, items.jiraBoardOnly] },
    ]);
    await open(page, 'webhook-ready');
    const board = await edit(page, 'Board');
    await pickOption(board, 'Trigger mode', 'No automatic trigger');

    await connectionSelect(board).selectOption(items.jiraBoardOnly.id);

    await expect(paneSelect(board, 'Trigger mode')).toContainText('No automatic trigger');
    await expectMode(board, 'Webhook', 'disabled');
  });
});

/** Opens the page in a shell scenario (no project connections scenario). */
async function openShell(page: Page, scenario: Parameters<typeof seedShell>[1]): Promise<void> {
  await seedShell(page, scenario);
  await seedLists(page, NO_RUNS_IN_PROGRESS);
  await page.goto(REPO_BOARD);
  await expect(block(page, 'Repository')).toBeVisible();
  await expect(block(page, 'Board')).toBeVisible();
}

test.describe('BR-10 and BR-14: a saved Webhook on a connection that is not ready', () => {
  test('BR-10: the block warns, and Polling can be picked in the pane and saved', async ({ page }) => {
    await openShell(page, 'webhookMissing');
    const board = block(page, 'Board');
    await expect(board.getByText('Webhook is not set up for GitHub yet.')).toBeVisible();
    // The problem is announced to screen readers.
    await expect(board.getByRole('status').filter({ hasText: 'Webhook is not set up for GitHub yet.' })).toBeVisible();

    const opened = await edit(page, 'Board');
    await expect(paneSelect(opened, 'Trigger mode')).toContainText('Webhook');
    await pickOption(opened, 'Trigger mode', 'Polling');
    await expectMode(opened, 'Webhook', 'disabled');
    await saveButton(opened, 'Board').click();

    await expect(board.getByText(/^Polling every/)).toBeVisible();
    await expect(board.getByText('Webhook is not set up for GitHub yet.')).toHaveCount(0);
  });

  test('BR-14: Use Polling saves Polling, clears the warning and leaves focus on Edit', async ({ page }) => {
    await openShell(page, 'webhookMissing');
    const board = block(page, 'Board');
    await board.getByRole('button', { name: 'Use Polling, every 10 min' }).click();

    await expect(board.getByText('Polling every 10 min')).toBeVisible();
    await expect(board.getByText('Webhook is not set up for GitHub yet.')).toHaveCount(0);
    await expect(board.getByRole('button', { name: 'Use Polling, every 10 min' })).toHaveCount(0);
    await expect(board.getByRole('button', { name: 'Edit board' })).toBeFocused();
    // The block's status region stays on the page, empty, so the next problem is read aloud.
    await expect(board.getByRole('status')).toBeEmpty();
  });
});

test.describe('BR-11: a ready connection offers both modes', () => {
  test('BR-11: Webhook and Polling are both enabled in both panes, with no warning', async ({ page }) => {
    await open(page, 'webhook-ready');
    await expect(panel(page).getByText(/Webhook is not set up/)).toHaveCount(0);

    for (const side of ['Repository', 'Board'] as const) {
      const opened = await edit(page, side);
      await expectMode(opened, 'Webhook', 'enabled');
      await expectMode(opened, 'Polling', 'enabled');
      await expect(opened.getByText(/Not set up for/)).toHaveCount(0);
      await opened.getByRole('button', { name: 'Cancel' }).click();
    }
  });
});

test.describe('BR-13: a connection shared by both sides', () => {
  async function pickMovesOne(page: Page, picked: Side): Promise<void> {
    await open(page, 'webhook-ready');
    const other = picked === 'Board' ? 'Repository' : 'Board';
    const opened = await edit(page, picked);
    await expect(
      opened.getByText(
        `The ${other.toLowerCase()} uses this connection too. The webhook is set up once for both, but this trigger mode is only for the ${picked.toLowerCase()}.`,
      ),
    ).toBeVisible();

    await pickOption(opened, 'Trigger mode', 'Polling');
    await saveButton(opened, picked).click();

    await expect(block(page, picked).getByText(/^Polling every/)).toBeVisible();
    await expect(block(page, other).getByText('Webhook', { exact: true })).toBeVisible();
  }

  // Literal titles: the e2e gate looks a case up by its title, so it cannot find one built in a loop.
  test('BR-9: on a shared connection a pick on Repository leaves the Board mode as it is', async ({ page }) => {
    await pickMovesOne(page, 'Repository');
  });

  test('BR-9: on a shared connection a pick on Board leaves the Repository mode as it is', async ({ page }) => {
    await pickMovesOne(page, 'Board');
  });
});

test.describe('BR-23: a reader who may only view sees the state and cannot change it', () => {
  const READ_PERMISSIONS = ['project:read', 'run:read', 'agent:read', 'connection:read', 'setup:read'] as const;

  async function signInReadOnly(page: Page): Promise<void> {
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
              permissions: READ_PERMISSIONS.map((permission) => ({ permission, condition: 'any' })),
            },
          ],
        },
      },
    ]);
  }

  /** No Edit or Choose, and no button or link that fixes a problem. */
  async function expectNoControls(page: Page): Promise<void> {
    await expect(
      panel(page).getByRole('button', { name: /^(Edit|Choose|Set up webhook|Use Polling|Check now)/ }),
    ).toHaveCount(0);
    await expect(panel(page).getByRole('link', { name: /^(Reconnect|Match people|Open Connections)$/ })).toHaveCount(0);
    await expect(page.getByRole('radio')).toHaveCount(0);
    await expect(page.getByRole('complementary')).toHaveCount(0);
  }

  test('BR-23: a webhook that is not ready is said, with who to ask and no fix button', async ({ page }) => {
    await signInReadOnly(page);
    await open(page, 'webhook-not-ready');

    const board = block(page, 'Board');
    await expect(board.getByText('Webhook', { exact: true })).toBeVisible();
    await expect(board.getByText(/^Webhook is not set up for GitHub yet\. .+/)).toBeVisible();
    await expectNoControls(page);
  });

  test('BR-23: a connection that needs reconnect has no Reconnect link', async ({ page }) => {
    await signInReadOnly(page);
    await open(page, 'repository-needs-reconnect');

    await expect(block(page, 'Repository')).toContainText('Needs reconnect');
    await expectNoControls(page);
  });

  test('BR-23: a ready connection reads as text with no warning', async ({ page }) => {
    await signInReadOnly(page);
    await open(page, 'webhook-ready');

    await expect(block(page, 'Board').getByText('Webhook', { exact: true })).toBeVisible();
    await expect(panel(page).getByText(/Webhook is not set up/)).toHaveCount(0);
    await expectNoControls(page);
  });
});

test.describe('BR-42: a repository with no board', () => {
  test('TC-42.1: Board is optional, Repository is set, and the Runs page raises no board warning', async ({ page }) => {
    // A matched person, so the Runs page has nothing else to warn about.
    await answerJson(page, [
      {
        path: `/connections/${items.githubRepositoryOnly.id}/user-mappings$`,
        body: { items: userMappingFixtures.slice(0, 1), total: 1, page: 1, pageSize: 1 },
      },
    ]);
    await open(page, 'repository-only');

    await expect(block(page, 'Board').getByText(BOARD_OPTIONAL)).toBeVisible();
    await expect(block(page, 'Repository')).toContainText('harbor-labs/invoicer-api');

    await page.goto(`${BASE}/runs`);
    await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
    await expect(page.getByText('No board set. No tickets will be picked up.')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Open Sources' })).toHaveCount(0);
  });
});

test.describe('BR-43: a board with no repository', () => {
  test('TC-43.1: Repository asks for one and Board still shows its choice', async ({ page }) => {
    await open(page, 'github-and-jira');
    await remove(page, 'Repository');

    await expect(block(page, 'Repository').getByText(REPOSITORY_REQUIRED)).toBeVisible();
    await expect(block(page, 'Board')).toContainText('Acme product board');
  });
});

test.describe('BR-46: only the side whose connection needs reconnect is affected', () => {
  test('TC-46.1: the repository works and the board needs reconnect', async ({ page }) => {
    await open(page, 'board-needs-reconnect');

    await expect(block(page, 'Repository')).toContainText('Connected');
    await expect(block(page, 'Repository').getByRole('link', { name: 'Reconnect' })).toHaveCount(0);
    await expect(block(page, 'Board')).toContainText('Needs reconnect');
    await expect(block(page, 'Board').getByRole('link', { name: 'Reconnect' })).toBeVisible();
  });

  test('TC-46.2: the repository needs reconnect and the board works', async ({ page }) => {
    await open(page, 'repository-needs-reconnect');

    await expect(block(page, 'Repository')).toContainText('Needs reconnect');
    await expect(block(page, 'Repository').getByRole('link', { name: 'Reconnect' })).toBeVisible();
    await expect(block(page, 'Board')).toContainText('Connected');
  });
});

test.describe('BR-47: connecting an empty side is not blocked', () => {
  test('TC-47.1: with runs in progress, picking a plugin and a board for an empty Board saves it', async ({ page }) => {
    await open(page, 'repository-only', runsInProgress(2));
    const opened = await choose(page, 'Board');
    await connectionSelect(opened).selectOption(items.githubRepositoryOnly.id);
    await pickOption(opened, 'Board', 'invoicer-api issues');
    await saveButton(opened, 'Board').click();

    await expect(block(page, 'Board').getByText('invoicer-api issues', { exact: true })).toBeVisible();
    await expect(page.getByText(/runs are still in progress/)).toHaveCount(0);
  });
});

test.describe('BR-48: Remove empties one side only', () => {
  test('TC-48.1: Remove on Board asks first, empties it, keeps Repository and drops the board trigger mode', async ({
    page,
  }) => {
    await open(page, 'github-and-jira');
    await expect(block(page, 'Board').getByText('Trigger mode for ticket comments')).toBeVisible();
    const dialog = await askRemove(page, 'Board');
    await expect(
      dialog.getByText('New comments on the board stop starting runs. The connection stays on Connections.'),
    ).toBeVisible();
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();

    await expect(block(page, 'Board').getByText(BOARD_OPTIONAL)).toBeVisible();
    await expect(block(page, 'Repository')).toContainText('harbor-labs/invoicer-api');
    await expect(block(page, 'Board').getByText(/Trigger mode/)).toHaveCount(0);
  });

  test('TC-48.2: Remove on Repository asks first and empties it', async ({ page }) => {
    await open(page, 'github-and-jira');
    const dialog = await askRemove(page, 'Repository');
    await expect(
      dialog.getByText("Runs can't start until you choose a repository. The connection stays on Connections."),
    ).toBeVisible();
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();

    await expect(block(page, 'Repository').getByText(REPOSITORY_REQUIRED)).toBeVisible();
  });

  test('TC-48.4: after Remove the same plugin and a board set the board again with no credentials asked', async ({
    page,
  }) => {
    await open(page, 'github-and-jira');
    await remove(page, 'Board');

    const opened = await choose(page, 'Board');
    await connectionSelect(opened).selectOption(items.jiraBoardOnly.id);
    await pickOption(opened, 'Board', 'Acme product board');
    await saveButton(opened, 'Board').click();

    await expect(block(page, 'Board')).toContainText('Jira');
    await expect(block(page, 'Board')).toContainText('Acme product board');
    await expect(page.getByLabel('API token')).toHaveCount(0);
  });

  test('TC-48.5: a refused Remove of the board shows the refusal in the confirm and keeps the board', async ({
    page,
  }) => {
    await open(page, 'github-and-jira', runsInProgress(2));
    const dialog = await askRemove(page, 'Board');
    await dialog.getByRole('button', { name: 'Remove', exact: true }).click();

    await expect(dialog.getByText(refusal(2))).toBeVisible();
    await expect(block(page, 'Board')).toContainText('Acme product board');
  });

  test('TC-48.6: Cancel closes the confirm, keeps the pane and the side stays set', async ({ page }) => {
    await open(page, 'github-and-jira');
    const dialog = await askRemove(page, 'Board');
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    await expect(dialog).toHaveCount(0);
    await expect(pane(page, 'Board')).toBeVisible();
    await expect(block(page, 'Board')).toContainText('Acme product board');
  });
});

test.describe('Remove from project is a danger action (issue 735)', () => {
  for (const side of ['Repository', 'Board'] as const) {
    test(`Remove from project has the danger style in the Edit ${side.toLowerCase()} pane`, async ({ page }) => {
      await open(page, 'github-and-jira');
      const button = (await edit(page, side)).getByRole('button', { name: 'Remove from project' });
      const fail = await page.evaluate(() => {
        const probe = document.createElement('span');
        probe.style.color = 'var(--fail)';
        document.body.append(probe);
        const color = getComputedStyle(probe).color;
        probe.remove();
        return color;
      });
      await expect(button).toHaveCSS('color', fail);
    });
  }
});

test.describe('BR-50: no plugin of the side type is connected', () => {
  test('TC-50.1: Repository says to connect a repository plugin, and Open Connections opens Connections', async ({
    page,
  }) => {
    await open(page, 'board-only');

    const repository = block(page, 'Repository');
    await expect(repository.getByText('Connect a repository plugin first.')).toBeVisible();
    await expect(repository.getByRole('button', { name: 'Choose repository' })).toHaveCount(0);
    await repository.getByRole('link', { name: 'Open Connections' }).click();

    await expect(page).toHaveURL(new RegExp(`${BASE}/desk/connections$`));
    await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  });

  test('TC-50.2: Board says to connect a board plugin with Open Connections and no choice', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await answerJson(page, [
      {
        path: `/api/projects/${INVOICER_API}/connections$`,
        body: [{ ...items.githubRepositoryOnly, capabilities: { code: true, board: false } }],
      },
    ]);
    await seedLists(page, NO_RUNS_IN_PROGRESS);
    await page.goto(REPO_BOARD);

    const board = block(page, 'Board');
    await expect(board.getByText('Connect a board plugin first.')).toBeVisible();
    await expect(board.getByRole('link', { name: 'Open Connections' })).toBeVisible();
    await expect(board.getByRole('button', { name: 'Choose board' })).toHaveCount(0);
  });
});

test.describe('BR-51: picking and saving the repository', () => {
  test('TC-51.1: a plugin, a repository from its list and Save repository show plugin, account and repository', async ({
    page,
  }) => {
    await open(page, 'same-connection');
    await remove(page, 'Repository');

    const opened = await choose(page, 'Repository');
    await connectionSelect(opened).selectOption(items.githubBoth.id);
    await pickOption(opened, 'Repository', 'harbor-labs/invoicer-api');
    await saveButton(opened, 'Repository').click();

    const repository = block(page, 'Repository');
    await expect(repository).toContainText('GitHub · harbor-labs');
    await expect(repository.getByText('harbor-labs/invoicer-api', { exact: true })).toBeVisible();
    await expect(repository.getByRole('button', { name: 'Edit repository' })).toBeVisible();
  });

  test('TC-51.2: the repository list shows loading, then an error, then "No repositories found" with its hint', async ({
    page,
  }) => {
    const repos = `/api/projects/${INVOICER_API}/connections/[^/]+/repos$`;
    // Loading: the list request is held until released.
    await answerRequest(page, { method: 'GET', path: repos, times: 1, hold: true });
    await open(page, 'plugin-without-repositories');
    const opened = await choose(page, 'Repository');
    await connectionSelect(opened).selectOption(items.githubNotUsed.id);
    await expect(opened.getByRole('status', { name: 'Loading repositories' })).toBeVisible();
    await page.evaluate(() => (window as unknown as { __releaseHeldRequest(): void }).__releaseHeldRequest());
    // Empty: the connection lists nothing.
    await expect(opened.getByText('No repositories found')).toBeVisible();
    await expect(
      opened.getByText(
        'This plugin has no repository this project can use. Check what the connection can access, then try again.',
      ),
    ).toBeVisible();

    // Error: every request for the list fails.
    const failing = await page.context().newPage();
    await answerRequest(failing, { method: 'GET', path: repos, times: 50 });
    await open(failing, 'plugin-without-repositories');
    const other = await choose(failing, 'Repository');
    await connectionSelect(other).selectOption(items.githubNotUsed.id);
    await expect(other.getByText('Could not load repositories')).toBeVisible();
  });

  test('TC-51.3: with a plugin and no repository picked Save repository stays off', async ({ page }) => {
    await open(page, 'plugin-without-repositories');
    const opened = await choose(page, 'Repository');
    await connectionSelect(opened).selectOption(items.githubNotUsed.id);

    await expect(saveButton(opened, 'Repository')).toBeDisabled();
  });
});

test.describe('BR-52: picking and saving the board', () => {
  test('TC-52.1: a plugin, a board from its list and Save board show plugin, account and board', async ({ page }) => {
    await open(page, 'same-connection');
    await remove(page, 'Board');

    const opened = await choose(page, 'Board');
    await connectionSelect(opened).selectOption(items.githubBoth.id);
    await pickOption(opened, 'Board', 'invoicer-web issues');
    await saveButton(opened, 'Board').click();

    const board = block(page, 'Board');
    await expect(board).toContainText('GitHub · harbor-labs');
    await expect(board.getByText('invoicer-web issues', { exact: true })).toBeVisible();
  });

  test('TC-52.2: a connection with no boards shows "No boards found" with its hint', async ({ page }) => {
    await open(page, 'plugin-without-repositories');
    const opened = await choose(page, 'Board');
    await connectionSelect(opened).selectOption(items.githubNotUsed.id);

    await expect(opened.getByText('No boards found')).toBeVisible();
    await expect(
      opened.getByText(
        'This plugin has no board this project can use. Check what the connection can access, then try again.',
      ),
    ).toBeVisible();
  });
});

test.describe('#495: a board shows its name, not its id', () => {
  test('#495: the Board block and the Board pane show the board name when its path is an id', async ({ page }) => {
    const connection = items.githubBoth;
    const boardId = 'harbor-labs/invoicer-api';
    await answerJson(page, [
      {
        path: `/api/projects/${INVOICER_API}/connections/${connection.id}/boards$`,
        body: [boardOf(boardId, 'Sprint board'), boardOf('harbor-labs/other', 'Other board')],
      },
    ]);
    await open(page, 'same-connection');

    const board = block(page, 'Board');
    await expect(board.getByText('Sprint board', { exact: true })).toBeVisible();
    await expect(board.getByText(boardId)).toHaveCount(0);

    const list = await openSelect(await edit(page, 'Board'), 'Board');
    await expect(list.getByRole('radio', { name: 'Sprint board' })).toBeVisible();
    await expect(list.getByRole('radio', { name: 'Other board' })).toBeVisible();
  });
});

test.describe('#729: the Edit pane selectors are dropdowns', () => {
  for (const [side, picked] of [
    ['Repository', 'harbor-labs/invoicer-api'],
    ['Board', 'invoicer-api issues'],
  ] as const) {
    test(`#729: Edit ${side.toLowerCase()} shows only the picked items until a dropdown is opened`, async ({
      page,
    }) => {
      await open(page, 'webhook-ready');
      const opened = await edit(page, side);
      await expect(paneSelect(opened, side)).toContainText(picked);
      await expect(paneSelect(opened, 'Trigger mode')).toContainText('Webhook');
      await expect(opened.getByRole('radio')).toHaveCount(0);

      const list = await openSelect(opened, side);
      await expect(list.getByRole('radio', { name: picked, exact: true })).toBeChecked();
      await page.keyboard.press('Escape');
      await expect(opened.getByRole('radio')).toHaveCount(0);
      await expect(opened).toBeVisible();

      const modes = await openSelect(opened, 'Trigger mode');
      await expect(modes.getByRole('radio')).toHaveCount(3);
      await pickOption(opened, 'Trigger mode', 'Polling');
      await expect(paneSelect(opened, 'Trigger mode')).toContainText('Polling');
      await expect(opened.getByRole('radio')).toHaveCount(0);
    });
  }
});

test.describe('BR-53: changing the plugin empties the choice', () => {
  test('TC-53.1: another plugin clears the repository, swaps the list and turns Save repository off', async ({
    page,
  }) => {
    await twoPlugins(page);
    const opened = await choose(page, 'Repository');
    await connectionSelect(opened).selectOption(items.githubBoth.id);
    await pickOption(opened, 'Repository', 'first-org/api');
    await expect(saveButton(opened, 'Repository')).toBeEnabled();

    await connectionSelect(opened).selectOption(items.githubRepositoryOnly.id);

    const list = await openSelect(opened, 'Repository');
    await expect(list.getByRole('radio', { name: 'first-org/api' })).toHaveCount(0);
    await expect(list.getByRole('radio', { name: 'second-org/infra' })).toBeVisible();
    await expect(list.getByRole('radio', { name: 'second-org/infra' })).not.toBeChecked();
    await closeSelect(opened, 'Repository');
    await expect(saveButton(opened, 'Repository')).toBeDisabled();
  });

  test('TC-53.2: after the change a repository of the new list turns Save repository on', async ({ page }) => {
    await twoPlugins(page);
    const opened = await choose(page, 'Repository');
    await connectionSelect(opened).selectOption(items.githubBoth.id);
    await pickOption(opened, 'Repository', 'first-org/api');
    await connectionSelect(opened).selectOption(items.githubRepositoryOnly.id);
    await pickOption(opened, 'Repository', 'second-org/infra');

    await expect(saveButton(opened, 'Repository')).toBeEnabled();
  });

  test('TC-53.3: another plugin in Board clears the board choice and turns Save board off', async ({ page }) => {
    await twoPlugins(page);
    const opened = await choose(page, 'Board');
    await connectionSelect(opened).selectOption(items.githubBoth.id);
    await pickOption(opened, 'Board', 'First board');
    await expect(saveButton(opened, 'Board')).toBeEnabled();

    await connectionSelect(opened).selectOption(items.githubRepositoryOnly.id);

    const list = await openSelect(opened, 'Board');
    await expect(list.getByRole('radio', { name: 'First board' })).toHaveCount(0);
    await expect(list.getByRole('radio', { name: 'Second board' })).toBeVisible();
    await expect(list.getByRole('radio', { name: 'Second board' })).not.toBeChecked();
    await closeSelect(opened, 'Board');
    await expect(saveButton(opened, 'Board')).toBeDisabled();
  });
});

test.describe('Unsaved changes ask before they are dropped', () => {
  test('leaving the page with unsaved picks asks first: Keep editing stays, Discard leaves', async ({ page }) => {
    await open(page, 'github-and-jira');
    const patches = patchesOf(page);
    const opened = await change(page, 'Repository', 'harbor-labs/invoicer-web');
    const leave = opened.getByRole('link', { name: 'Open Connections' });
    const dialog = page.getByRole('dialog', { name: 'Discard changes?' });

    await leave.click();
    await dialog.getByRole('button', { name: 'Keep editing' }).click();
    await expect(page).toHaveURL(/desk\/sources/);
    await expect(paneSelect(opened, 'Repository')).toContainText('harbor-labs/invoicer-web');

    await leave.click();
    await dialog.getByRole('button', { name: 'Discard' }).click();
    await expect(page).toHaveURL(/desk\/connections/);
    expect(patches).toEqual([]);
  });

  for (const [item, path] of [
    ['Limits', /desk\/limits/],
    ['Advance', /desk\/advance/],
  ] as const) {
    test(`#736: leaving Sources for ${item} with unsaved picks asks first`, async ({ page }) => {
      await open(page, 'github-and-jira');
      const patches = patchesOf(page);
      const opened = await change(page, 'Repository', 'harbor-labs/invoicer-web');
      const leave = page
        .getByRole('navigation', { name: 'Project menu' })
        .getByRole('link', { name: item, exact: true });
      const dialog = page.getByRole('dialog', { name: 'Discard changes?' });

      await leave.click();
      await dialog.getByRole('button', { name: 'Keep editing' }).click();
      await expect(page).toHaveURL(/desk\/sources/);
      await expect(paneSelect(opened, 'Repository')).toContainText('harbor-labs/invoicer-web');

      await leave.click();
      await dialog.getByRole('button', { name: 'Discard' }).click();
      await expect(page).toHaveURL(path);
      expect(patches).toEqual([]);
    });
  }
});

test.describe('#482: the page uses the page width', () => {
  test('#482: the Repository and Board blocks are wider than the old 620 px cap', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, 'same-connection');

    for (const side of ['Repository', 'Board'] as const) {
      const box = await block(page, side).boundingBox();
      expect(box?.width ?? 0, `${side} block width`).toBeGreaterThan(700);
    }
  });
});

test.describe('BR-16: going back to the saved connection', () => {
  test('BR-16: the saved trigger mode returns with the saved connection, so nothing is left to save', async ({
    page,
  }) => {
    // Jira cannot take Webhook yet, so picking it in the pane picks Polling.
    await answerJson(page, [
      { path: `/api/projects/${INVOICER_API}/connections$`, body: [GITHUB, items.jiraBoardOnly] },
    ]);
    await open(page, 'webhook-ready');
    const board = await edit(page, 'Board');
    await expect(paneSelect(board, 'Trigger mode')).toContainText('Webhook');

    await connectionSelect(board).selectOption(items.jiraBoardOnly.id);
    await expect(paneSelect(board, 'Trigger mode')).toContainText('Polling');
    await connectionSelect(board).selectOption(GITHUB.id);
    await expect(paneSelect(board, 'Trigger mode')).toContainText('Webhook');
    await pickOption(board, 'Board', 'invoicer-api issues');
    await expect(saveButton(board, 'Board')).toBeDisabled();
  });
});

test.describe('BR-17: per-repository webhooks of two repositories', () => {
  test('BR-17: leaving Webhook on one does not say the other side still uses that webhook', async ({ page }) => {
    await open(page, 'gitlab-two-repos-webhook');
    const repository = await edit(page, 'Repository');
    await pickOption(repository, 'Trigger mode', 'Polling');

    await expect(
      repository.getByText(
        "Agent Desk cannot remove old webhooks at GitLab. Delete the old webhook in GitLab's settings.",
      ),
    ).toBeVisible();
    await expect(repository.getByText(/Keep the webhook/)).toHaveCount(0);
  });
});

/** One working GitHub connection with 9 repositories, enough for the search box; none is picked yet. */
async function nineRepositories(page: Page): Promise<void> {
  const only = { ...GITHUB, id: items.githubBoth.id, accountName: 'first-org' };
  const api = `/api/projects/${INVOICER_API}/connections`;
  await setProjectConnectionsScenario(page, 'no-plugin');
  await answerJson(page, [
    { path: `${api}$`, body: [only] },
    { path: `${api}/${only.id}/repos$`, body: Array.from({ length: 9 }, (_, i) => repo(`first-org/repo-${i + 1}`)) },
  ]);
  await seedLists(page, NO_RUNS_IN_PROGRESS);
  await page.goto(REPO_BOARD);
  await expect(block(page, 'Repository').getByText(REPOSITORY_REQUIRED)).toBeVisible();
}

test.describe('#729: searching and keyboard picks in the dropdown', () => {
  test('#729: search filters a long list, and is empty again after a pick', async ({ page }) => {
    await nineRepositories(page);
    const opened = await choose(page, 'Repository');
    await connectionSelect(opened).selectOption(items.githubBoth.id);
    const list = await openSelect(opened, 'Repository');
    const search = opened.getByRole('searchbox', { name: 'Search repositories' });
    await expect(list.getByRole('radio')).toHaveCount(9);

    await search.fill('repo-9');
    await expect(list.getByRole('radio')).toHaveCount(1);
    await pickOption(opened, 'Repository', 'first-org/repo-9');
    await expect(paneSelect(opened, 'Repository')).toContainText('first-org/repo-9');

    await openSelect(opened, 'Repository');
    await expect(search).toHaveValue('');
    await expect(list.getByRole('radio')).toHaveCount(9);
  });

  for (const key of ['Enter', 'Space']) {
    test(`#729: ${key} picks the focused card when nothing is picked yet`, async ({ page }) => {
      await twoPlugins(page);
      const opened = await choose(page, 'Repository');
      await connectionSelect(opened).selectOption(items.githubBoth.id);
      await paneSelect(opened, 'Repository').focus();
      await page.keyboard.press('Enter');
      await expect(opened.getByRole('radio', { name: 'first-org/api' })).toBeFocused();

      await page.keyboard.press(key);

      await expect(opened.getByRole('radio')).toHaveCount(0);
      await expect(paneSelect(opened, 'Repository')).toContainText('first-org/api');
      await expect(saveButton(opened, 'Repository')).toBeEnabled();
    });

    test(`#729: ${key} picks a card when a search hides the current pick`, async ({ page }) => {
      await nineRepositories(page);
      const opened = await choose(page, 'Repository');
      await connectionSelect(opened).selectOption(items.githubBoth.id);
      await pickOption(opened, 'Repository', 'first-org/repo-1');
      await openSelect(opened, 'Repository');
      await opened.getByRole('searchbox', { name: 'Search repositories' }).fill('repo-9');
      // Past the clear button of the search box to the only card left.
      await page.keyboard.press('Tab');
      await page.keyboard.press('Tab');
      await expect(opened.getByRole('radio', { name: 'first-org/repo-9' })).toBeFocused();

      await page.keyboard.press(key);

      await expect(opened.getByRole('radio')).toHaveCount(0);
      await expect(paneSelect(opened, 'Repository')).toContainText('first-org/repo-9');
    });
  }
});

test.describe('#729: the dropdowns on a phone screen', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  for (const side of ['Repository', 'Board'] as const) {
    test(`#729: the Trigger mode list of Edit ${side.toLowerCase()} opens fully on screen`, async ({ page }) => {
      await open(page, 'webhook-ready');
      const opened = await edit(page, side);

      await openSelect(opened, 'Trigger mode');

      const list = opened.getByRole('dialog', { name: 'Trigger mode', exact: true });
      await expect(list).toBeInViewport({ ratio: 1 });
    });
  }

  test('#783: the Trigger mode list of Edit repository opens above the control when it does not fit below', async ({
    page,
  }) => {
    await open(page, 'webhook-ready');
    const opened = await edit(page, 'Repository');

    await openSelect(opened, 'Trigger mode');

    const list = opened.getByRole('dialog', { name: 'Trigger mode', exact: true });
    await expect(list).toBeInViewport({ ratio: 1 });
    const control = await paneSelect(opened, 'Trigger mode').boundingBox();
    const box = await list.boundingBox();
    if (!control || !box) throw new Error('the control and the open list must both be on screen');
    // The case only means something while the list is taller than the room left under the control.
    expect(box.height).toBeGreaterThan(844 - (control.y + control.height));
    expect(box.y + box.height).toBeLessThanOrEqual(control.y);
  });

  test('#783: on a short phone the picked Trigger mode card is fully shown in the list that opens', async ({
    page,
  }) => {
    // Short enough that the list is capped on either side of the control, so its last card starts out cut off.
    await page.setViewportSize({ width: 375, height: 620 });
    await open(page, 'webhook-ready');
    const opened = await edit(page, 'Repository');
    await pickOption(opened, 'Trigger mode', 'No automatic trigger');

    const cards = await openSelect(opened, 'Trigger mode');

    await expect(cards.getByRole('radio', { name: 'No automatic trigger', exact: true })).toBeFocused();
    const picked = cards.locator(':scope > *').filter({ has: page.getByRole('radio', { checked: true }) });
    await expect(picked).toBeInViewport({ ratio: 1 });
  });

  // On the 844px phone of this block the control sits too low for the list to fit under it; 1100px leaves the room.
  for (const { height, where } of [
    { height: 1100, where: 'below' },
    { height: 844, where: 'above' },
  ]) {
    test(`#783: a searchable repository list that opens ${where} stays on screen with its search box, also filtered`, async ({
      page,
    }) => {
      await page.setViewportSize({ width: 390, height });
      await nineRepositories(page);
      const opened = await choose(page, 'Repository');
      await connectionSelect(opened).selectOption(items.githubBoth.id);

      const cards = await openSelect(opened, 'Repository');

      const list = opened.getByRole('dialog', { name: 'Repository', exact: true });
      const search = opened.getByRole('searchbox', { name: 'Search repositories' });
      await expect(list).toBeInViewport({ ratio: 1 });
      await expect(search).toBeInViewport({ ratio: 1 });
      const control = await paneSelect(opened, 'Repository').boundingBox();
      const box = await list.boundingBox();
      const searchBefore = await search.boundingBox();
      if (!control || !box || !searchBefore) throw new Error('the control, the list and its search box must show');
      expect(box.y < control.y ? 'above' : 'below').toBe(where);

      await search.fill('repo-9');

      await expect(cards.getByRole('radio')).toHaveCount(1);
      await expect(list).toBeInViewport({ ratio: 1 });
      await expect(search).toBeInViewport({ ratio: 1 });
      expect((await search.boundingBox())?.y).toBe(searchBefore.y);
    });
  }

  test('#783: an open Trigger mode list stays beside its control when the screen gets shorter', async ({ page }) => {
    await open(page, 'webhook-ready');
    const opened = await edit(page, 'Repository');
    await openSelect(opened, 'Trigger mode');
    const list = opened.getByRole('dialog', { name: 'Trigger mode', exact: true });
    await expect(list).toBeInViewport({ ratio: 1 });

    await page.setViewportSize({ width: 390, height: 740 });

    await expect(list).toBeInViewport({ ratio: 1 });
    await expect.poll(() => gapToControl(paneSelect(opened, 'Trigger mode'), list)).toBe(4);
  });

  test('#783: an open Trigger mode list stays beside its control when the pane scrolls', async ({ page }) => {
    await page.setViewportSize({ width: 375, height: 560 });
    await open(page, 'webhook-ready');
    const opened = await edit(page, 'Repository');
    await openSelect(opened, 'Trigger mode');
    const list = opened.getByRole('dialog', { name: 'Trigger mode', exact: true });
    const control = paneSelect(opened, 'Trigger mode');
    const before = await control.boundingBox();

    await control.evaluate((el) => {
      let scroller = el.parentElement;
      while (
        scroller &&
        !(scroller.scrollHeight > scroller.clientHeight && /auto|scroll/.test(getComputedStyle(scroller).overflowY))
      )
        scroller = scroller.parentElement;
      if (!scroller) throw new Error('nothing around the control scrolls');
      scroller.scrollBy(0, 40);
    });

    // The case only means something once the control has moved.
    expect((await control.boundingBox())?.y).not.toBe(before?.y);
    await expect.poll(() => gapToControl(control, list)).toBe(4);
    await expect(list).toBeInViewport({ ratio: 1 });
  });
});

/** The room between a control and its open list, whichever side of it the list is on. */
async function gapToControl(control: Locator, list: Locator): Promise<number> {
  const a = await control.boundingBox();
  const b = await list.boundingBox();
  if (!a || !b) throw new Error('the control and the open list must both be on screen');
  return Math.round(b.y < a.y ? a.y - (b.y + b.height) : b.y - (a.y + a.height));
}

/** How each line of the removed status banner began. No block says any of these. */
const BANNER_LINE =
  /^(Not set up yet\.|Runs can't start\.|Tickets aren't picked up\.|Commands on the (board|repository) |Ready\. |Working\. )/;

async function expectNoStatusBanner(page: Page): Promise<void> {
  await expect(panel(page).getByText(BANNER_LINE)).toHaveCount(0);
  await expect(panel(page).getByText("A command didn't start a run?")).toHaveCount(0);
  await expect(panel(page).getByRole('link', { name: 'See ignored commands' })).toHaveCount(0);
}

/** A board on Polling in the given state, beside a repository that polls normally. */
async function boardPolls(page: Page, state: { pausedReason: 'rate_limited' } | { lastError: string }): Promise<void> {
  const healthy = triggerSideFixtures.mixed?.code;
  if (!healthy?.polling) throw new Error('the mixed fixture has no polling repository');
  await answerJson(page, [
    {
      path: `^/api/projects/${INVOICER_API}/connection$`,
      body: { ...healthy, polling: { ...healthy.polling, ...state }, code: healthy },
    },
  ]);
}

test.describe('#736: the page has no status banner; each problem shows in its block', () => {
  for (const scenario of ['webhook-ready', 'github-and-jira', 'same-connection'] as const) {
    test(`#736: no banner and no See ignored commands link when healthy (${scenario})`, async ({ page }) => {
      await open(page, scenario);
      await expect(block(page, 'Repository')).toContainText('harbor-labs/invoicer-api');

      await expectNoStatusBanner(page);
    });
  }

  const cases: [name: string, scenario: Scenario, side: Side, problem: string][] = [
    ['nothing connected', 'no-plugin', 'Repository', 'Connect a repository plugin first.'],
    ['no repository', 'plugin-without-repositories', 'Repository', REPOSITORY_REQUIRED],
    [
      'repository needs reconnect',
      'repository-needs-reconnect',
      'Repository',
      'GitHub no longer accepts this connection.',
    ],
    ['board needs reconnect', 'board-needs-reconnect', 'Board', 'Jira no longer accepts this connection.'],
    ['webhook not set up', 'webhook-not-ready', 'Board', 'Webhook is not set up for GitHub yet.'],
    ['nobody matched', 'repository-only', 'Repository', 'Nobody at GitHub is matched yet.'],
  ];
  for (const [name, scenario, side, problem] of cases) {
    test(`#736: no banner, the ${side} block says it: ${name}`, async ({ page }) => {
      await open(page, scenario);
      await expect(block(page, side).getByText(problem)).toBeVisible();

      await expectNoStatusBanner(page);
    });
  }

  test('#736: no banner, the Board block says it: plugin not installed', async ({ page }) => {
    await setUninstalledProvider(page);
    await seedLists(page, NO_RUNS_IN_PROGRESS);
    await page.goto(REPO_BOARD);
    await expect(block(page, 'Board').getByText(/^Trello is not installed on this deployment\./)).toBeVisible();

    await expectNoStatusBanner(page);
  });

  for (const [name, state, problem] of [
    ['polling paused', { pausedReason: 'rate_limited' }, /^Paused: Jira is limiting requests\./],
    ['last check failed', { lastError: 'Bad gateway' }, /^The last check failed\./],
  ] as const) {
    test(`#736: no banner, the Board block says it: ${name}`, async ({ page }) => {
      await boardPolls(page, state);
      await open(page, 'github-and-jira');
      await expect(block(page, 'Board').getByText(problem)).toBeVisible();

      await expectNoStatusBanner(page);
    });
  }
});
