import { expect, test, type Locator, type Page } from '@playwright/test';
import { projectConnectionItems } from '../../src/mocks/dto/connections';
import { INVOICER_API, ORG, answerJson, answerRequest, seedLists, setProjectConnectionsScenario } from './mock';

/*
 * The Repository and Board sections of the project's Repository and board page, mocked (BR-6, BR-17, BR-18, BR-19,
 * BR-20, BR-32, BR-41, BR-42, BR-43, BR-46, BR-47, BR-48, BR-50, BR-51, BR-52, BR-53). The mock API holds the state of
 * one page load, so a case that changes a section stays on the page (a reload starts the scenario again). The scenarios
 * are in src/mocks/msw/connections.ts: `repository-only`, `board-only`, `same-connection`, `github-and-jira`,
 * `plugin-without-repositories`, `repository-needs-reconnect`, `board-needs-reconnect`, `webhook-pending`,
 * `webhook-failing` and `no-plugin`. A project with runs in progress is seeded with `statuses: { running: n }`, so the
 * mock API refuses the change itself, as the API does.
 */
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const BASE = `/o/${ORG}/p/${INVOICER_API}`;
const REPO_BOARD = `${BASE}/desk/agent?tab=github`;
const items = projectConnectionItems;

const GITHUB = { ...items.githubBoth, capabilities: { code: true, board: true } };

/** The project has finished runs only, so nothing is in progress (BR-20). */
const NO_RUNS_IN_PROGRESS = { runs: { total: 3 } };
/** The project has `n` runs in progress. */
const runsInProgress = (n: number) => ({ runs: { total: n + 2, statuses: { running: n } } });

const refusal = (n: number) => `${n} runs are still in progress. Wait for them to finish or stop them, then try again.`;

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

const section = (page: Page, name: 'Repository' | 'Board'): Locator =>
  page
    .getByRole('main')
    .locator('section')
    .filter({ has: page.getByRole('heading', { level: 2, name, exact: true }) });

const plugin = (sec: Locator): Locator => sec.getByLabel('Connected plugin');
const triggerMode = (page: Page, side: 'Repository' | 'Board'): Locator =>
  page.getByRole('radiogroup', { name: `${side} trigger mode` });

async function open(page: Page, scenario: Scenario, lists: Parameters<typeof seedLists>[1] = NO_RUNS_IN_PROGRESS) {
  await setProjectConnectionsScenario(page, scenario);
  await seedLists(page, lists);
  await page.goto(REPO_BOARD);
  await expect(page.getByRole('heading', { name: 'Repository', level: 2, exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Board', level: 2, exact: true })).toBeVisible();
}

async function clear(page: Page, side: 'Repository' | 'Board'): Promise<Locator> {
  await section(page, side).getByRole('button', { name: 'Clear' }).click();
  const dialog = page.getByRole('dialog', {
    name: side === 'Repository' ? 'Clear the repository?' : 'Clear the board?',
  });
  await expect(dialog).toBeVisible();
  return dialog;
}

/** Change on a set section, then the repository or board of the same plugin picked from the list. */
async function change(page: Page, side: 'Repository' | 'Board', path: string): Promise<Locator> {
  const sec = section(page, side);
  await sec.getByRole('button', { name: 'Change' }).click();
  await sec.getByRole('radiogroup', { name: side, exact: true }).getByRole('radio', { name: path }).check();
  return sec;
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
  await expect(section(page, 'Repository').getByText('No repository set. Runs cannot start.')).toBeVisible();
}

test.describe('BR-6: each section shows its own state', () => {
  test('TC-6.1: with no connected plugin both sections say to connect one first, with Open Connections', async ({
    page,
  }) => {
    await open(page, 'no-plugin');

    for (const [side, text] of [
      ['Repository', 'Connect a repository plugin first.'],
      ['Board', 'Connect a board plugin first.'],
    ] as const) {
      const sec = section(page, side);
      await expect(sec.getByText(text)).toBeVisible();
      await expect(sec.getByRole('link', { name: 'Open Connections' })).toBeVisible();
    }
  });

  test('TC-6.2: plugins connected and neither section set shows both not-set texts, each with its picker', async ({
    page,
  }) => {
    await open(page, 'plugin-without-repositories');

    await expect(section(page, 'Repository').getByText('No repository set. Runs cannot start.')).toBeVisible();
    await expect(section(page, 'Board').getByText('No board set. No tickets will be picked up.')).toBeVisible();
    await expect(plugin(section(page, 'Repository'))).toBeVisible();
    await expect(plugin(section(page, 'Board'))).toBeVisible();
  });

  test('TC-6.3: a repository with no board shows the repository summary and the trigger mode in Repository only', async ({
    page,
  }) => {
    await open(page, 'repository-only');

    const repository = section(page, 'Repository');
    await expect(repository).toContainText('GitHub');
    await expect(repository).toContainText('harbor-labs');
    await expect(repository).toContainText('harbor-labs/invoicer-api');
    await expect(repository.getByRole('button', { name: 'Change' })).toBeVisible();
    await expect(repository.getByRole('button', { name: 'Clear' })).toBeVisible();
    await expect(section(page, 'Board').getByText('No board set. No tickets will be picked up.')).toBeVisible();
    await expect(repository.getByRole('radiogroup', { name: 'Repository trigger mode' })).toBeVisible();
    await expect(section(page, 'Board').getByRole('radiogroup', { name: /trigger mode/ })).toHaveCount(0);
  });

  test('TC-6.4: a board with no repository shows the board summary and the trigger mode in Board only', async ({
    page,
  }) => {
    await open(page, 'github-and-jira');
    // GitHub (a repository plugin) stays connected, so the empty Repository reads "not set", not "connect first".
    const dialog = await clear(page, 'Repository');
    await dialog.getByRole('button', { name: 'Clear', exact: true }).click();

    await expect(section(page, 'Repository').getByText('No repository set. Runs cannot start.')).toBeVisible();
    const board = section(page, 'Board');
    await expect(board).toContainText('Jira');
    await expect(board).toContainText('ACME');
    await expect(board.getByRole('radiogroup', { name: 'Board trigger mode' })).toBeVisible();
    await expect(section(page, 'Repository').getByRole('radiogroup', { name: /trigger mode/ })).toHaveCount(0);
  });

  test('TC-6.5: one connection for both sections shows the same plugin and account in both', async ({ page }) => {
    await open(page, 'same-connection');

    for (const side of ['Repository', 'Board'] as const) {
      await expect(section(page, side)).toContainText('GitHub');
      await expect(section(page, side)).toContainText('harbor-labs');
    }
  });

  test('TC-6.6: a GitHub repository and a Jira board show each its own plugin, account and path', async ({ page }) => {
    await open(page, 'github-and-jira');

    const repository = section(page, 'Repository');
    await expect(repository).toContainText('GitHub');
    await expect(repository).toContainText('harbor-labs/invoicer-api');
    const board = section(page, 'Board');
    await expect(board).toContainText('Jira');
    await expect(board).toContainText('ACME');
  });

  test('TC-6.7: a repository connection that needs reconnect shows so, and the working board shows working', async ({
    page,
  }) => {
    await open(page, 'repository-needs-reconnect');

    await expect(section(page, 'Repository')).toContainText('Needs reconnect');
    await expect(section(page, 'Board')).toContainText('Working');
    await expect(section(page, 'Board')).not.toContainText('Needs reconnect');
  });

  test('TC-6.8: a Webhook board whose hook is not working shows the warning, and Repository is unaffected', async ({
    page,
  }) => {
    await open(page, 'webhook-failing');

    await expect(section(page, 'Board').getByText('GitHub: hook is not working')).toBeVisible();
    await expect(section(page, 'Repository').getByText(/hook is not working/)).toHaveCount(0);
  });
});

test.describe('BR-17: the picker offers only the plugins of the section type', () => {
  test('TC-17.1: Repository offers the both-type plugin only; Board offers it and the board-only plugin', async ({
    page,
  }) => {
    await open(page, 'github-and-jira');

    const repository = section(page, 'Repository');
    await repository.getByRole('button', { name: 'Change' }).click();
    await expect(plugin(repository).locator('option')).toHaveCount(1);
    await expect(plugin(repository).locator('option')).toContainText(['GitHub']);

    const board = section(page, 'Board');
    await board.getByRole('button', { name: 'Change' }).click();
    await expect(plugin(board).locator('option')).toHaveCount(2);
    await expect(plugin(board).locator('option').filter({ hasText: 'GitHub' })).toHaveCount(1);
    await expect(plugin(board).locator('option').filter({ hasText: 'Jira' })).toHaveCount(1);
  });

  test('TC-17.2: with only a board-only plugin Repository says to connect one and has no picker; Board offers it', async ({
    page,
  }) => {
    await open(page, 'board-only');

    const repository = section(page, 'Repository');
    await expect(repository.getByText('Connect a repository plugin first.')).toBeVisible();
    await expect(plugin(repository)).toHaveCount(0);
    const board = section(page, 'Board');
    await board.getByRole('button', { name: 'Change' }).click();
    await expect(plugin(board).locator('option').filter({ hasText: 'Jira' })).toHaveCount(1);
  });
});

test.describe('BR-18: switching the board', () => {
  test('TC-18.1: another board of the same connection shows after Save board', async ({ page }) => {
    await open(page, 'same-connection');
    const sec = await change(page, 'Board', 'harbor-labs/invoicer-web');
    await sec.getByRole('button', { name: 'Save board' }).click();

    await expect(sec.getByText('harbor-labs/invoicer-web')).toBeVisible();
    await expect(sec).toContainText('GitHub');
    await expect(sec).toContainText('harbor-labs');
    await expect(sec.getByRole('button', { name: 'Change' })).toBeVisible();
  });

  test('TC-18.2: a board of another connection shows its plugin, account and board after Save board', async ({
    page,
  }) => {
    await open(page, 'github-and-jira');
    const sec = section(page, 'Board');
    await sec.getByRole('button', { name: 'Change' }).click();
    await plugin(sec).selectOption(items.githubRepositoryOnly.id);
    await sec
      .getByRole('radiogroup', { name: 'Board', exact: true })
      .getByRole('radio', { name: 'harbor-labs/invoicer-web' })
      .check();
    await sec.getByRole('button', { name: 'Save board' }).click();

    await expect(sec.getByText('harbor-labs/invoicer-web')).toBeVisible();
    await expect(sec).toContainText('GitHub');
    await expect(sec).not.toContainText('Jira');
  });
});

test.describe('BR-19: switching the repository', () => {
  test('TC-19.1: another repository of the connection shows after Save repository', async ({ page }) => {
    await open(page, 'same-connection');
    const sec = await change(page, 'Repository', 'harbor-labs/invoicer-web');
    await sec.getByRole('button', { name: 'Save repository' }).click();

    await expect(sec.getByText('harbor-labs/invoicer-web')).toBeVisible();
    await expect(sec.getByRole('button', { name: 'Change' })).toBeVisible();
  });
});

test.describe('BR-20: a switch or Clear is refused while runs are in progress', () => {
  test('TC-20.1: a refused repository switch shows the Banner, keeps the picker and its choice, and Save stays on', async ({
    page,
  }) => {
    await open(page, 'same-connection', runsInProgress(2));
    const sec = await change(page, 'Repository', 'harbor-labs/invoicer-web');
    await sec.getByRole('button', { name: 'Save repository' }).click();

    await expect(sec.getByText(refusal(2))).toBeVisible();
    await expect(sec.getByRole('link', { name: 'View runs in progress' })).toBeVisible();
    await expect(
      sec
        .getByRole('radiogroup', { name: 'Repository', exact: true })
        .getByRole('radio', { name: 'harbor-labs/invoicer-web' }),
    ).toBeChecked();
    await expect(sec.getByRole('button', { name: 'Save repository' })).toBeEnabled();
  });

  test('TC-20.2: a refused board switch shows the Banner in the Board section and keeps the picker', async ({
    page,
  }) => {
    await open(page, 'same-connection', runsInProgress(1));
    const sec = await change(page, 'Board', 'harbor-labs/invoicer-web');
    await sec.getByRole('button', { name: 'Save board' }).click();

    await expect(sec.getByText(refusal(1))).toBeVisible();
    await expect(sec.getByRole('radiogroup', { name: 'Board', exact: true })).toBeVisible();
    await expect(section(page, 'Repository').getByText(/runs are still in progress/)).toHaveCount(0);
  });

  test('TC-20.3: a refused Clear shows the Banner inside the confirm, the dialog stays and the section stays set', async ({
    page,
  }) => {
    await open(page, 'same-connection', runsInProgress(2));
    const dialog = await clear(page, 'Repository');
    await dialog.getByRole('button', { name: 'Clear', exact: true }).click();

    await expect(dialog.getByText(refusal(2))).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(section(page, 'Repository')).toContainText('harbor-labs/invoicer-api');
  });

  test('TC-20.5: after a refused switch, Save again succeeds, shows the new repository and the Banner is gone', async ({
    page,
  }) => {
    await refuseOnce(page, 2);
    await open(page, 'same-connection');
    const sec = await change(page, 'Repository', 'harbor-labs/invoicer-web');
    await sec.getByRole('button', { name: 'Save repository' }).click();
    await expect(sec.getByText(refusal(2))).toBeVisible();

    await sec.getByRole('button', { name: 'Save repository' }).click();

    await expect(sec.getByText(refusal(2))).toHaveCount(0);
    await expect(sec).toContainText('harbor-labs/invoicer-web');
    await expect(sec.getByRole('button', { name: 'Change' })).toBeVisible();
  });
});

test.describe('BR-32: the webhook row carries the old-webhook help', () => {
  test('TC-32.1: a section in Webhook mode shows that Agent Desk cannot remove old webhooks', async ({ page }) => {
    await open(page, 'webhook-pending');

    await expect(
      page.getByText(
        "Agent Desk cannot remove old webhooks at the provider. Delete the old webhook in the provider's settings.",
      ),
    ).toBeVisible();
  });
});

test.describe('BR-41: a Webhook side that is not registered', () => {
  test('TC-41.1: a side whose registration is pending shows the neutral "Setting up the webhook" and no warning', async ({
    page,
  }) => {
    await open(page, 'webhook-pending');

    await expect(section(page, 'Board').getByText('Setting up the webhook', { exact: true })).toBeVisible();
    await expect(page.getByText(/hook is not working/)).toHaveCount(0);
  });

  test('TC-41.2: a side not registered shows "hook is not working" with the reason, Register again and Switch to polling', async ({
    page,
  }) => {
    await open(page, 'webhook-failing');

    const sec = section(page, 'Board');
    await expect(sec.getByText('GitHub: hook is not working')).toBeVisible();
    await expect(sec.getByText(/Comments on this board do not start runs\./)).toBeVisible();
    await expect(sec.getByText(/cannot add webhooks to this board/i)).toBeVisible();
    await expect(sec.getByRole('button', { name: 'Register again' })).toBeVisible();
    await expect(sec.getByRole('button', { name: 'Switch to polling' })).toBeVisible();
  });

  test('TC-41.3: Register again, accepted by the provider, clears the warning', async ({ page }) => {
    await open(page, 'webhook-failing');
    const sec = section(page, 'Board');
    await sec.getByRole('button', { name: 'Register again' }).click();

    await expect(sec.getByText(/hook is not working/)).toHaveCount(0);
  });

  test('TC-41.4: Register again, refused by the provider, keeps the warning and shows the reason', async ({ page }) => {
    const reason = 'GitHub refused to add the webhook: the App lacks the permission.';
    await answerRequest(page, {
      method: 'POST',
      path: `/api/projects/${INVOICER_API}/connection/poll$`,
      times: 1,
      problem: { status: 409, title: 'Check refused', detail: reason },
    });
    await open(page, 'webhook-failing');
    const sec = section(page, 'Board');
    await sec.getByRole('button', { name: 'Register again' }).click();

    await expect(sec.getByText(reason)).toBeVisible();
    await expect(sec.getByText('GitHub: hook is not working')).toBeVisible();
    await expect(sec.getByText(/cannot add webhooks to this board/i)).toBeVisible();
  });

  test('TC-41.5: Switch to polling shows Polling mode and clears the warning', async ({ page }) => {
    await open(page, 'webhook-failing');
    const sec = section(page, 'Board');
    await sec.getByRole('button', { name: 'Switch to polling' }).click();

    await expect(triggerMode(page, 'Board').getByRole('radio', { name: 'Polling' })).toBeChecked();
    await expect(sec.getByText(/hook is not working/)).toHaveCount(0);
  });
});

test.describe('BR-42: a repository with no board', () => {
  test('TC-42.1: Board says no board is set, Repository is set, and the Runs page shows the no-board notice', async ({
    page,
  }) => {
    await open(page, 'repository-only');

    await expect(section(page, 'Board').getByText('No board set. No tickets will be picked up.')).toBeVisible();
    await expect(section(page, 'Repository')).toContainText('harbor-labs/invoicer-api');

    await page.goto(`${BASE}/runs`);
    await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
    await expect(page.getByText('No board set. No tickets will be picked up.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Open Connections' })).toBeVisible();
  });
});

test.describe('BR-43: a board with no repository', () => {
  test('TC-43.1: Repository says no repository is set and Board shows its summary', async ({ page }) => {
    await open(page, 'github-and-jira');
    const dialog = await clear(page, 'Repository');
    await dialog.getByRole('button', { name: 'Clear', exact: true }).click();

    await expect(section(page, 'Repository').getByText('No repository set. Runs cannot start.')).toBeVisible();
    await expect(section(page, 'Board')).toContainText('ACME');
  });
});

test.describe('BR-46: only the side whose connection needs reconnect is affected', () => {
  test('TC-46.1: the repository works and the board needs reconnect', async ({ page }) => {
    await open(page, 'board-needs-reconnect');

    await expect(section(page, 'Repository')).toContainText('Working');
    await expect(section(page, 'Board')).toContainText('Needs reconnect');
  });

  test('TC-46.2: the repository needs reconnect and the board works', async ({ page }) => {
    await open(page, 'repository-needs-reconnect');

    await expect(section(page, 'Repository')).toContainText('Needs reconnect');
    await expect(section(page, 'Board')).toContainText('Working');
  });
});

test.describe('BR-47: connecting an empty side is not blocked', () => {
  test('TC-47.1: with runs in progress, picking a plugin and a board for an empty Board section saves it', async ({
    page,
  }) => {
    await open(page, 'repository-only', runsInProgress(2));
    const sec = section(page, 'Board');
    await plugin(sec).selectOption(items.githubRepositoryOnly.id);
    await sec
      .getByRole('radiogroup', { name: 'Board', exact: true })
      .getByRole('radio', { name: 'harbor-labs/invoicer-api' })
      .check();
    await sec.getByRole('button', { name: 'Save board' }).click();

    await expect(sec.getByText('harbor-labs/invoicer-api')).toBeVisible();
    await expect(sec.getByRole('button', { name: 'Change' })).toBeVisible();
    await expect(page.getByText(/runs are still in progress/)).toHaveCount(0);
  });
});

test.describe('BR-48: Clear empties one section only', () => {
  test('TC-48.1: Clear on Board asks "Clear the board?", empties it, keeps Repository and drops the board trigger row', async ({
    page,
  }) => {
    await open(page, 'github-and-jira');
    await expect(triggerMode(page, 'Board')).toBeVisible();
    const dialog = await clear(page, 'Board');
    await expect(dialog.getByText('The connection stays on Connections.')).toBeVisible();
    await dialog.getByRole('button', { name: 'Clear', exact: true }).click();

    await expect(section(page, 'Board').getByText('No board set. No tickets will be picked up.')).toBeVisible();
    await expect(section(page, 'Repository')).toContainText('harbor-labs/invoicer-api');
    await expect(triggerMode(page, 'Board')).toHaveCount(0);
  });

  test('TC-48.2: Clear on Repository asks "Clear the repository?" and empties it', async ({ page }) => {
    await open(page, 'github-and-jira');
    const dialog = await clear(page, 'Repository');
    await dialog.getByRole('button', { name: 'Clear', exact: true }).click();

    await expect(section(page, 'Repository').getByText('No repository set. Runs cannot start.')).toBeVisible();
  });

  test('TC-48.4: after Clear the same plugin and a board set the board again with no credentials asked', async ({
    page,
  }) => {
    await open(page, 'github-and-jira');
    const dialog = await clear(page, 'Board');
    await dialog.getByRole('button', { name: 'Clear', exact: true }).click();
    const sec = section(page, 'Board');
    await expect(sec.getByText('No board set. No tickets will be picked up.')).toBeVisible();

    await plugin(sec).selectOption(items.jiraBoardOnly.id);
    await sec.getByRole('radiogroup', { name: 'Board', exact: true }).getByRole('radio', { name: 'ACME' }).check();
    await sec.getByRole('button', { name: 'Save board' }).click();

    await expect(sec).toContainText('Jira');
    await expect(sec).toContainText('ACME');
    await expect(page.getByLabel('API token')).toHaveCount(0);
  });

  test('TC-48.5: a refused Clear shows the refusal Banner in the confirm', async ({ page }) => {
    await open(page, 'github-and-jira', runsInProgress(2));
    const dialog = await clear(page, 'Board');
    await dialog.getByRole('button', { name: 'Clear', exact: true }).click();

    await expect(dialog.getByText(refusal(2))).toBeVisible();
    await expect(section(page, 'Board')).toContainText('ACME');
  });

  test('TC-48.6: Cancel closes the confirm and the section stays set', async ({ page }) => {
    await open(page, 'github-and-jira');
    const dialog = await clear(page, 'Board');
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    await expect(dialog).toHaveCount(0);
    await expect(section(page, 'Board')).toContainText('ACME');
  });
});

test.describe('BR-50: no plugin of the section type is connected', () => {
  test('TC-50.1: Repository says to connect a repository plugin, has no picker, and Open Connections opens Connections', async ({
    page,
  }) => {
    await open(page, 'board-only');

    const sec = section(page, 'Repository');
    await expect(sec.getByText('Connect a repository plugin first.')).toBeVisible();
    await expect(plugin(sec)).toHaveCount(0);
    await sec.getByRole('link', { name: 'Open Connections' }).click();

    await expect(page).toHaveURL(new RegExp(`${BASE}/desk/connections$`));
    await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  });

  test('TC-50.2: Board says to connect a board plugin with Open Connections and no picker', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-only');
    await answerJson(page, [
      {
        path: `/api/projects/${INVOICER_API}/connections$`,
        body: [{ ...items.githubRepositoryOnly, capabilities: { code: true, board: false } }],
      },
    ]);
    await seedLists(page, NO_RUNS_IN_PROGRESS);
    await page.goto(REPO_BOARD);

    const sec = section(page, 'Board');
    await expect(sec.getByText('Connect a board plugin first.')).toBeVisible();
    await expect(sec.getByRole('link', { name: 'Open Connections' })).toBeVisible();
    await expect(plugin(sec)).toHaveCount(0);
  });
});

test.describe('BR-51: picking and saving the repository', () => {
  test('TC-51.1: a plugin, a repository from its list and Save repository show plugin, account and repository', async ({
    page,
  }) => {
    await open(page, 'same-connection');
    const dialog = await clear(page, 'Repository');
    await dialog.getByRole('button', { name: 'Clear', exact: true }).click();
    const sec = section(page, 'Repository');
    await expect(sec.getByText('No repository set. Runs cannot start.')).toBeVisible();

    await plugin(sec).selectOption(items.githubBoth.id);
    await sec
      .getByRole('radiogroup', { name: 'Repository', exact: true })
      .getByRole('radio', { name: 'harbor-labs/invoicer-api' })
      .check();
    await sec.getByRole('button', { name: 'Save repository' }).click();

    await expect(sec).toContainText('GitHub');
    await expect(sec).toContainText('harbor-labs');
    await expect(sec.getByText('harbor-labs/invoicer-api')).toBeVisible();
    await expect(sec.getByRole('button', { name: 'Change' })).toBeVisible();
    await expect(sec.getByRole('button', { name: 'Clear' })).toBeVisible();
  });

  test('TC-51.2: the repository list shows loading, then an error, then "No repositories found" with its hint', async ({
    page,
  }) => {
    const repos = `/api/projects/${INVOICER_API}/connections/[^/]+/repos$`;
    // Loading: the list request is held until released.
    await answerRequest(page, { method: 'GET', path: repos, times: 1, hold: true });
    await open(page, 'plugin-without-repositories');
    const sec = section(page, 'Repository');
    await plugin(sec).selectOption(items.githubNotUsed.id);
    await expect(sec.getByRole('status', { name: 'Loading repositories' })).toBeVisible();
    await page.evaluate(() => (window as unknown as { __releaseHeldRequest(): void }).__releaseHeldRequest());
    // Empty: the connection lists nothing.
    await expect(sec.getByText('No repositories found')).toBeVisible();
    await expect(
      sec.getByText(
        'This plugin has no repository this project can use. Check what the connection can access, then try again.',
      ),
    ).toBeVisible();

    // Error: every request for the list fails.
    const failing = await page.context().newPage();
    await answerRequest(failing, { method: 'GET', path: repos, times: 50 });
    await setProjectConnectionsScenario(failing, 'plugin-without-repositories');
    await seedLists(failing, NO_RUNS_IN_PROGRESS);
    await failing.goto(REPO_BOARD);
    await plugin(section(failing, 'Repository')).selectOption(items.githubNotUsed.id);
    await expect(section(failing, 'Repository').getByText('Could not load repositories')).toBeVisible();
  });

  test('TC-51.3: with a plugin and no repository picked Save repository stays off', async ({ page }) => {
    await open(page, 'plugin-without-repositories');
    const sec = section(page, 'Repository');
    await plugin(sec).selectOption(items.githubNotUsed.id);

    await expect(sec.getByRole('button', { name: 'Save repository' })).toBeDisabled();
  });
});

test.describe('BR-52: picking and saving the board', () => {
  test('TC-52.1: a plugin, a board from its list and Save board show plugin, account and board', async ({ page }) => {
    await open(page, 'same-connection');
    const dialog = await clear(page, 'Board');
    await dialog.getByRole('button', { name: 'Clear', exact: true }).click();
    const sec = section(page, 'Board');
    await expect(sec.getByText('No board set. No tickets will be picked up.')).toBeVisible();

    await plugin(sec).selectOption(items.githubBoth.id);
    await sec
      .getByRole('radiogroup', { name: 'Board', exact: true })
      .getByRole('radio', { name: 'harbor-labs/invoicer-web' })
      .check();
    await sec.getByRole('button', { name: 'Save board' }).click();

    await expect(sec).toContainText('GitHub');
    await expect(sec).toContainText('harbor-labs');
    await expect(sec.getByText('harbor-labs/invoicer-web')).toBeVisible();
  });

  test('TC-52.2: a connection with no boards shows "No boards found" with its hint', async ({ page }) => {
    await open(page, 'plugin-without-repositories');
    const sec = section(page, 'Board');
    await plugin(sec).selectOption(items.githubNotUsed.id);

    await expect(sec.getByText('No boards found')).toBeVisible();
    await expect(
      sec.getByText(
        'This plugin has no board this project can use. Check what the connection can access, then try again.',
      ),
    ).toBeVisible();
  });
});

test.describe('BR-53: changing the plugin empties the choice', () => {
  test('TC-53.1: another plugin clears the repository, swaps the list and turns Save repository off', async ({
    page,
  }) => {
    await twoPlugins(page);
    const sec = section(page, 'Repository');
    await plugin(sec).selectOption(items.githubBoth.id);
    const list = sec.getByRole('radiogroup', { name: 'Repository', exact: true });
    await list.getByRole('radio', { name: 'first-org/api' }).check();
    await expect(sec.getByRole('button', { name: 'Save repository' })).toBeEnabled();

    await plugin(sec).selectOption(items.githubRepositoryOnly.id);

    await expect(list.getByRole('radio', { name: 'first-org/api' })).toHaveCount(0);
    await expect(list.getByRole('radio', { name: 'second-org/infra' })).toBeVisible();
    await expect(list.getByRole('radio', { name: 'second-org/infra' })).not.toBeChecked();
    await expect(sec.getByRole('button', { name: 'Save repository' })).toBeDisabled();
  });

  test('TC-53.2: after the change a repository of the new list turns Save repository on', async ({ page }) => {
    await twoPlugins(page);
    const sec = section(page, 'Repository');
    await plugin(sec).selectOption(items.githubBoth.id);
    await sec
      .getByRole('radiogroup', { name: 'Repository', exact: true })
      .getByRole('radio', { name: 'first-org/api' })
      .check();
    await plugin(sec).selectOption(items.githubRepositoryOnly.id);
    await sec
      .getByRole('radiogroup', { name: 'Repository', exact: true })
      .getByRole('radio', { name: 'second-org/infra' })
      .check();

    await expect(sec.getByRole('button', { name: 'Save repository' })).toBeEnabled();
  });

  test('TC-53.3: another plugin in Board clears the board choice and turns Save board off', async ({ page }) => {
    await twoPlugins(page);
    const sec = section(page, 'Board');
    await plugin(sec).selectOption(items.githubBoth.id);
    const list = sec.getByRole('radiogroup', { name: 'Board', exact: true });
    await list.getByRole('radio', { name: 'first-org/board' }).check();
    await expect(sec.getByRole('button', { name: 'Save board' })).toBeEnabled();

    await plugin(sec).selectOption(items.githubRepositoryOnly.id);

    await expect(list.getByRole('radio', { name: 'first-org/board' })).toHaveCount(0);
    await expect(list.getByRole('radio', { name: 'second-org/board' })).toBeVisible();
    await expect(list.getByRole('radio', { name: 'second-org/board' })).not.toBeChecked();
    await expect(sec.getByRole('button', { name: 'Save board' })).toBeDisabled();
  });
});
