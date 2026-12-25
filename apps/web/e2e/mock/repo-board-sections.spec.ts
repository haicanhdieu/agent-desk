import { expect, test, type Locator, type Page } from '@playwright/test';
import { projectConnectionItems } from '../../src/mocks/dto/connections';
import { ids } from '../../src/mocks/dto/ids';
import { triggerSideFixtures } from '../../src/mocks/dto/projects';
import {
  INVOICER_API,
  ORG,
  answerJson,
  answerRequest,
  seedLists,
  seedShell,
  setProjectConnectionsScenario,
} from './mock';

/*
 * The Repository and Board sections of the project's Repository and board page, mocked (BR-6, BR-17, BR-18, BR-19,
 * BR-20, BR-32, BR-42, BR-43, BR-46, BR-47, BR-48, BR-50, BR-51, BR-52, BR-53). The mock API holds the state of
 * one page load, so a case that changes a section stays on the page (a reload starts the scenario again). The scenarios
 * are in src/mocks/msw/connections.ts: `repository-only`, `board-only`, `same-connection`, `github-and-jira`,
 * `plugin-without-repositories`, `repository-needs-reconnect`, `board-needs-reconnect`, `webhook-ready`,
 * `webhook-not-ready` and `no-plugin`; the shell scenarios `webhookNotReadyPolling`, `webhookMissing` and `webhookReady`
 * (src/mocks/msw/shellScenarios.ts) cover the trigger switcher (BR-8 to BR-14, BR-23). A project with runs in progress is seeded with `statuses: { running: n }`, so the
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

test.describe('#482: the panel uses the page width and the trigger mode options stay on one line', () => {
  test('#482: Repository and Board sections are wider than the old 620 px cap and each trigger mode option is one line', async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await open(page, 'same-connection');

    for (const side of ['Repository', 'Board'] as const) {
      const box = await section(page, side).boundingBox();
      expect(box?.width ?? 0, `${side} section width`).toBeGreaterThan(700);

      const options = triggerMode(page, side).getByRole('radio');
      expect(await options.count()).toBeGreaterThanOrEqual(2);
      for (const option of await options.all()) {
        const lines = await option.evaluate((el) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          return new Set(Array.from(range.getClientRects(), (r) => Math.round(r.top))).size;
        });
        expect(lines, `${side} option "${await option.innerText()}" line count`).toBe(1);
      }
    }
  });
});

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
    await expect(
      section(page, 'Board').getByText(
        'Optional. Choose one if jobs are described somewhere else, like Jira or Trello.',
      ),
    ).toBeVisible();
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
    await expect(
      section(page, 'Board').getByText(
        'Optional. Choose one if jobs are described somewhere else, like Jira or Trello.',
      ),
    ).toBeVisible();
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
    await expect(board).toContainText('Acme product board');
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
    await expect(board).toContainText('Acme product board');
  });

  test('TC-6.7: a repository connection that needs reconnect shows so, and the working board shows working', async ({
    page,
  }) => {
    await open(page, 'repository-needs-reconnect');

    await expect(section(page, 'Repository')).toContainText('Needs reconnect');
    await expect(section(page, 'Board')).toContainText('Working');
    await expect(section(page, 'Board')).not.toContainText('Needs reconnect');
  });

  test('TC-6.8: a Webhook board on a connection that is not ready shows the warning in Board only', async ({
    page,
  }) => {
    await open(page, 'webhook-not-ready');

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

test.describe('#672: the board summary', () => {
  test('#672: keeps the stored board name when the board list cannot be read', async ({ page }) => {
    await answerJson(page, [
      { path: `/connections/${items.jiraBoardOnly.id}/boards$`, status: 502, body: { title: 'Bad gateway' } },
    ]);
    await open(page, 'github-and-jira');
    await expect(section(page, 'Board')).toContainText('Acme product board');
  });
});

test.describe('BR-18: switching the board', () => {
  test('TC-18.1: another board of the same connection shows after Save board', async ({ page }) => {
    await open(page, 'same-connection');
    const sec = await change(page, 'Board', 'invoicer-web issues');
    await sec.getByRole('button', { name: 'Save board' }).click();

    await expect(sec.getByText('invoicer-web issues', { exact: true })).toBeVisible();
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
      .getByRole('radio', { name: 'invoicer-web issues' })
      .check();
    await sec.getByRole('button', { name: 'Save board' }).click();

    await expect(sec.getByText('invoicer-web issues', { exact: true })).toBeVisible();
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
    const sec = await change(page, 'Board', 'invoicer-web issues');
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
    await open(page, 'webhook-ready');

    await expect(
      page.getByText(
        "Agent Desk cannot remove old webhooks at the provider. Delete the old webhook in the provider's settings.",
      ),
    ).toBeVisible();
  });
});

const modeOf = (page: Page, side: 'Repository' | 'Board', mode: 'Webhook' | 'Polling'): Locator =>
  triggerMode(page, side).getByRole('radio', { name: mode });
const whyOff = (page: Page, side: 'Repository' | 'Board'): Locator =>
  section(page, side).getByRole('button', { name: 'Why is Webhook off?' });
const TIP = "Webhook is not ready. Configure it from the connection's menu on the Connections page: Configure webhook.";
const tip = (page: Page): Locator => page.getByRole('status').filter({ hasText: TIP });

/** Opens the Repository and board page of a shell scenario (no project connections scenario). */
async function openShell(page: Page, scenario: Parameters<typeof seedShell>[1]): Promise<void> {
  await seedShell(page, scenario);
  await seedLists(page, NO_RUNS_IN_PROGRESS);
  await page.goto(REPO_BOARD);
  await expect(page.getByRole('heading', { name: 'Repository', level: 2, exact: true })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Board', level: 2, exact: true })).toBeVisible();
}

/** The answer of a project whose Repository and Board are on two connections, with the same readiness on both. */
const notReady = { ready: false, reason: 'not_configured' } as const;
async function answerTwoConnections(page: Page, ready: boolean): Promise<void> {
  const fixtures = triggerSideFixtures;
  const base = fixtures['lastFailure'];
  if (!base) throw new Error('no per-side fixture named lastFailure');
  const webhookReady = ready ? { ready: true, reason: null } : notReady;
  const side = { ...base, webhookReady };
  // Both sides read the same state; the code side carries no `code` of its own.
  const { code, ...sideOnly } = side;
  await answerJson(page, [
    {
      path: '^/api/projects/[^/]+/connection$',
      body: { ...sideOnly, code: code ?? sideOnly },
    },
  ]);
}

test.describe('BR-8: a connection that is not ready turns Webhook off on both sections', () => {
  test('BR-8: the switcher shows on Repository and Board with Webhook disabled, an (i) beside it, and Polling selectable', async ({
    page,
  }) => {
    await seedShell(page, 'webhookMixed');
    await answerTwoConnections(page, false);
    await seedLists(page, NO_RUNS_IN_PROGRESS);
    await page.goto(REPO_BOARD);

    for (const side of ['Repository', 'Board'] as const) {
      await expect(triggerMode(page, side)).toBeVisible();
      await expect(modeOf(page, side, 'Webhook')).toBeDisabled();
      await expect(modeOf(page, side, 'Polling')).toBeEnabled();
      await expect(modeOf(page, side, 'Polling')).toBeChecked();
      await expect(whyOff(page, side)).toBeVisible();
    }
  });

  test('BR-8: Polling can be picked and saved while Webhook stays off', async ({ page }) => {
    await openShell(page, 'webhookNotReadyPolling');
    await modeOf(page, 'Board', 'Polling').click();

    await expect(modeOf(page, 'Board', 'Polling')).toBeChecked();
    await expect(modeOf(page, 'Board', 'Webhook')).toBeDisabled();
  });
});

test.describe('BR-9: the (i) explains how to set up the webhook', () => {
  test('BR-9: hovering the (i) shows the tip that points to Configure webhook', async ({ page }) => {
    await openShell(page, 'webhookNotReadyPolling');
    await whyOff(page, 'Board').hover();

    await expect(tip(page)).toBeVisible();
  });

  test('BR-9: keyboard focus on the (i) shows the tip, and Escape closes it', async ({ page }) => {
    await openShell(page, 'webhookNotReadyPolling');
    await whyOff(page, 'Board').focus();
    await expect(tip(page)).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(tip(page)).toHaveCount(0);
    await expect(whyOff(page, 'Board')).toBeFocused();
  });

  test('BR-9: a tap on the (i) shows the tip', async ({ page }) => {
    await openShell(page, 'webhookNotReadyPolling');
    await whyOff(page, 'Board').click();

    await expect(tip(page)).toBeVisible();
  });
});

test.describe('BR-10 and BR-14: a saved Webhook on a connection that is not ready', () => {
  test('BR-10: the switcher still shows, the warning names the reason, and Polling can be picked', async ({ page }) => {
    await openShell(page, 'webhookMissing');

    await expect(triggerMode(page, 'Board')).toBeVisible();
    await expect(modeOf(page, 'Board', 'Webhook')).toBeChecked();
    await expect(modeOf(page, 'Board', 'Webhook')).toBeDisabled();
    await expect(section(page, 'Board').getByText('GitHub: hook is not working')).toBeVisible();
    await expect(section(page, 'Board').getByText(/Comments on this board do not start runs\./)).toBeVisible();

    await modeOf(page, 'Board', 'Polling').click();
    await expect(modeOf(page, 'Board', 'Polling')).toBeChecked();
    await expect(section(page, 'Board').getByText(/hook is not working/)).toHaveCount(0);
  });

  test('BR-14: Switch to polling saves Polling and clears the warning', async ({ page }) => {
    await openShell(page, 'webhookMissing');
    const board = section(page, 'Board');
    await board.getByRole('button', { name: 'Switch to polling' }).click();

    await expect(modeOf(page, 'Board', 'Polling')).toBeChecked();
    await expect(board.getByText(/hook is not working/)).toHaveCount(0);
    await expect(board.getByRole('button', { name: 'Switch to polling' })).toHaveCount(0);
  });
});

test.describe('BR-11: a ready connection offers both modes', () => {
  test('BR-11: Webhook and Polling are both enabled on both sections, with no "why off" (i) and no warning', async ({
    page,
  }) => {
    await seedShell(page, 'webhookMixed');
    await answerTwoConnections(page, true);
    await seedLists(page, NO_RUNS_IN_PROGRESS);
    await page.goto(REPO_BOARD);

    for (const side of ['Repository', 'Board'] as const) {
      await expect(modeOf(page, side, 'Webhook')).toBeEnabled();
      await expect(modeOf(page, side, 'Polling')).toBeEnabled();
      await expect(whyOff(page, side)).toHaveCount(0);
    }
    await expect(page.getByText(/hook is not working/)).toHaveCount(0);
  });
});

const about = (page: Page, side: 'Repository' | 'Board'): Locator =>
  section(page, side).getByRole('button', { name: 'About trigger modes' });

test.describe('BR-13: a connection shared by both sections', () => {
  const HINT = 'Repository and board share this connection, so the change applies to both.';

  async function pickMovesBoth(page: Page, picked: 'Repository' | 'Board'): Promise<void> {
    await open(page, 'webhook-ready');

    for (const side of ['Repository', 'Board'] as const) {
      await expect(section(page, side).getByText(HINT)).toHaveCount(0);
      await about(page, side).hover();
      await expect(section(page, side).getByRole('status').getByText(HINT)).toBeVisible();
      await page.mouse.move(0, 0);
      await expect(modeOf(page, side, 'Webhook')).toBeChecked();
    }
    const menu = page.getByRole('navigation', { name: 'Project menu' });
    await expect(menu.getByRole('region', { name: 'Repository' })).not.toContainText('Polling');

    await modeOf(page, picked, 'Polling').click();

    for (const side of ['Repository', 'Board'] as const) {
      await expect(modeOf(page, side, 'Polling')).toBeChecked();
    }
    // The saved setting reached the Repository side too.
    // The side menu keeps the status text in the tooltip of the connected dot.
    await expect(
      menu.getByRole('region', { name: 'Repository' }).getByRole('img', { name: 'Connected' }),
    ).toHaveAttribute('title', /Polling every/);
  }

  // Literal titles: the e2e gate looks a case up by its title, so it cannot find one built in a loop.
  test('BR-13: both sections have a switcher and the hint in its (i), and a pick on Repository moves both', async ({
    page,
  }) => {
    await pickMovesBoth(page, 'Repository');
  });

  test('BR-13: both sections have a switcher and the hint in its (i), and a pick on Board moves both', async ({
    page,
  }) => {
    await pickMovesBoth(page, 'Board');
  });

  test('BR-13: while a mode save is in flight the switcher is disabled and the (i) still opens its tip', async ({
    page,
  }) => {
    // Both sections start on Polling with a ready connection; picking Webhook turns the controls off while it saves.
    await seedShell(page, 'webhookMixed');
    await answerTwoConnections(page, true);
    await seedLists(page, NO_RUNS_IN_PROGRESS);
    await answerRequest(page, { method: 'PATCH', path: `/api/projects/${INVOICER_API}$`, times: 1, hold: true });
    await page.goto(REPO_BOARD);
    await modeOf(page, 'Board', 'Webhook').click();

    await expect(modeOf(page, 'Board', 'Webhook')).toBeDisabled();
    await expect(modeOf(page, 'Board', 'Polling')).toBeDisabled();
    await about(page, 'Board').hover();
    await expect(section(page, 'Board').getByRole('status').filter({ hasText: 'Webhook' })).toBeVisible();

    await page.evaluate(() => (window as unknown as { __releaseHeldRequest(): void }).__releaseHeldRequest());
    await expect(modeOf(page, 'Board', 'Webhook')).toBeEnabled();
  });
});

test.describe('BR-23: a reader without connection:create sees the state and cannot change it', () => {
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

  test('BR-23: a not-ready connection reads as text with "Webhook is not ready.", no control, no dialog link', async ({
    page,
  }) => {
    await signInReadOnly(page);
    await openShell(page, 'webhookMissing');

    const board = section(page, 'Board');
    await expect(board.getByText('Webhook', { exact: true })).toBeVisible();
    await expect(board.getByText('Webhook is not ready.')).toBeVisible();
    await expect(page.getByRole('radiogroup')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Switch to polling' })).toHaveCount(0);
    await expect(page.getByText('Configure webhook')).toHaveCount(0);
  });

  test('BR-23: a ready connection reads as text without the not-ready line', async ({ page }) => {
    await signInReadOnly(page);
    await openShell(page, 'webhookReady');

    await expect(section(page, 'Board').getByText('Webhook', { exact: true })).toBeVisible();
    await expect(page.getByText('Webhook is not ready.')).toHaveCount(0);
    await expect(page.getByRole('radiogroup')).toHaveCount(0);
  });
});

test.describe('BR-42: a repository with no board', () => {
  test('TC-42.1: Board says no board is set, Repository is set, and the Runs page shows the no-board notice', async ({
    page,
  }) => {
    await open(page, 'repository-only');

    await expect(
      section(page, 'Board').getByText(
        'Optional. Choose one if jobs are described somewhere else, like Jira or Trello.',
      ),
    ).toBeVisible();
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
    await expect(section(page, 'Board')).toContainText('Acme product board');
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
      .getByRole('radio', { name: 'invoicer-api issues' })
      .check();
    await sec.getByRole('button', { name: 'Save board' }).click();

    await expect(sec.getByText('invoicer-api issues', { exact: true })).toBeVisible();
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

    await expect(
      section(page, 'Board').getByText(
        'Optional. Choose one if jobs are described somewhere else, like Jira or Trello.',
      ),
    ).toBeVisible();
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
    await expect(
      sec.getByText('Optional. Choose one if jobs are described somewhere else, like Jira or Trello.'),
    ).toBeVisible();

    await plugin(sec).selectOption(items.jiraBoardOnly.id);
    await sec
      .getByRole('radiogroup', { name: 'Board', exact: true })
      .getByRole('radio', { name: 'Acme product board' })
      .check();
    await sec.getByRole('button', { name: 'Save board' }).click();

    await expect(sec).toContainText('Jira');
    await expect(sec).toContainText('Acme product board');
    await expect(page.getByLabel('API token')).toHaveCount(0);
  });

  test('TC-48.5: a refused Clear shows the refusal Banner in the confirm', async ({ page }) => {
    await open(page, 'github-and-jira', runsInProgress(2));
    const dialog = await clear(page, 'Board');
    await dialog.getByRole('button', { name: 'Clear', exact: true }).click();

    await expect(dialog.getByText(refusal(2))).toBeVisible();
    await expect(section(page, 'Board')).toContainText('Acme product board');
  });

  test('TC-48.6: Cancel closes the confirm and the section stays set', async ({ page }) => {
    await open(page, 'github-and-jira');
    const dialog = await clear(page, 'Board');
    await dialog.getByRole('button', { name: 'Cancel' }).click();

    await expect(dialog).toHaveCount(0);
    await expect(section(page, 'Board')).toContainText('Acme product board');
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
    await expect(
      sec.getByText('Optional. Choose one if jobs are described somewhere else, like Jira or Trello.'),
    ).toBeVisible();

    await plugin(sec).selectOption(items.githubBoth.id);
    await sec
      .getByRole('radiogroup', { name: 'Board', exact: true })
      .getByRole('radio', { name: 'invoicer-web issues' })
      .check();
    await sec.getByRole('button', { name: 'Save board' }).click();

    await expect(sec).toContainText('GitHub');
    await expect(sec).toContainText('harbor-labs');
    await expect(sec.getByText('invoicer-web issues', { exact: true })).toBeVisible();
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

test.describe('#495: a board shows its name, not its id', () => {
  test('#495: the Board summary and the Board picker show the board name when its path is an id', async ({ page }) => {
    const connection = items.githubBoth;
    const boardId = 'harbor-labs/invoicer-api';
    await answerJson(page, [
      {
        path: `/api/projects/${INVOICER_API}/connections/${connection.id}/boards$`,
        body: [boardOf(boardId, 'Sprint board'), boardOf('harbor-labs/other', 'Other board')],
      },
    ]);
    await open(page, 'same-connection');

    const sec = section(page, 'Board');
    await expect(sec.getByText('Sprint board', { exact: true })).toBeVisible();
    await expect(sec.getByText(boardId)).toHaveCount(0);

    await sec.getByRole('button', { name: 'Change' }).click();
    const list = sec.getByRole('radiogroup', { name: 'Board', exact: true });
    await expect(list.getByRole('radio', { name: 'Sprint board' })).toBeVisible();
    await expect(list.getByRole('radio', { name: 'Other board' })).toBeVisible();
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
    await list.getByRole('radio', { name: 'First board' }).check();
    await expect(sec.getByRole('button', { name: 'Save board' })).toBeEnabled();

    await plugin(sec).selectOption(items.githubRepositoryOnly.id);

    await expect(list.getByRole('radio', { name: 'First board' })).toHaveCount(0);
    await expect(list.getByRole('radio', { name: 'Second board' })).toBeVisible();
    await expect(list.getByRole('radio', { name: 'Second board' })).not.toBeChecked();
    await expect(sec.getByRole('button', { name: 'Save board' })).toBeDisabled();
  });
});
