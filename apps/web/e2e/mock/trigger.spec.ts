import { expect, test, type Page } from '@playwright/test';
import type { ProjectConnectionDto } from '@agentdesk/contracts';
import { triggerSideFixtures } from '../../src/mocks/dto/projects';
import { INVOICER_API, ORG, answerJson, seedShell } from './mock';

test('switch the trigger from webhook to polling every 5 min', async ({ page }) => {
  await offerBothModes(page);
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/agent?tab=github`);
  const connection = page.getByRole('region', { name: 'Repository and board' });
  await expect(connection.getByRole('radio', { name: 'Webhook' })).toBeChecked();

  await connection.getByRole('radio', { name: 'Polling' }).check();
  await expect(connection.getByRole('radio', { name: 'Polling' })).toBeChecked();
  // Polling starts at the default interval, 5 min.
  await expect(
    connection.getByRole('radiogroup', { name: 'Check every' }).getByRole('radio', { name: '5 min', exact: true }),
  ).toBeChecked();
  await expect(page.getByText('Polling every 5 min')).toBeVisible();

  // Saved on the server: the project list shows the new trigger.
  await page.getByRole('link', { name: 'Agent Desk, all projects' }).click();
  const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'invoicer-api', exact: true }) });
  await expect(row).toContainText('Polling every 5 min');
});

const AGENT_TAB = `/o/${ORG}/p/${INVOICER_API}/desk/agent?tab=github`;
const CONNECTION_PATH = '^/api/projects/[^/]+/connection$';
const tab = (page: Page) => page.getByRole('region', { name: 'Repository and board' });

/**
 * The stock mock lists only the saved mode in `modes` of the connection answer, as if no mode could be switched. A
 * connection that can carry a hook offers both, so these cases state that in the answer (a mock gap, see the PR notes).
 */
async function offerBothModes(page: Page): Promise<void> {
  await page.addInitScript((path) => {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response = await original(input, init);
      const req = input instanceof Request ? input : undefined;
      const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
      const url = new URL(req ? req.url : String(input), window.location.href);
      if (method !== 'GET' || !new RegExp(path).test(url.pathname)) return response;
      const body: unknown = await response.clone().json();
      return new Response(JSON.stringify({ ...(body as object), modes: ['webhook', 'polling'] }), {
        status: response.status,
        headers: { 'content-type': 'application/json' },
      });
    };
  }, CONNECTION_PATH);
}

/** What the project connection answers, for a side the stock mock cannot put in that state. */
async function answerConnection(page: Page, fixture: string): Promise<void> {
  const body: ProjectConnectionDto | undefined = triggerSideFixtures[fixture];
  if (!body) throw new Error(`no per-side fixture named ${fixture}`);
  await answerJson(page, [{ path: CONNECTION_PATH, body }]);
}

test.describe('BR-5: both modes offered; last failure and app-level delivery shown', () => {
  test('TC-5.3: an app-level side offers both modes and says it needs no webhook of its own', async ({ page }) => {
    await answerConnection(page, 'appLevel');
    await page.goto(AGENT_TAB);

    const group = tab(page).getByRole('radiogroup', { name: 'Board trigger mode' });
    await expect(group.getByRole('radio', { name: 'Webhook' })).toBeVisible();
    await expect(group.getByRole('radio', { name: 'Polling' })).toBeVisible();
    const muted = tab(page).getByText('Delivered by the app; this board needs no webhook of its own.');
    await expect(muted).toBeVisible();
    // The line shows in either mode: pick the other one and it is still there.
    const other = (await group.getByRole('radio', { name: 'Webhook' }).isChecked()) ? 'Polling' : 'Webhook';
    await group.getByRole('radio', { name: other }).check();
    await expect(group.getByRole('radio', { name: other })).toBeChecked();
    await expect(muted).toBeVisible();
    // The side has no hook of its own: nothing mentions one failing or being set up.
    await expect(
      tab(page).getByText(/Last webhook setup failed|Could not set up the webhook|No webhook on/),
    ).toHaveCount(0);
  });

  test('TC-5.3: an app-level side saved on Polling shows the same note and offers both modes', async ({ page }) => {
    await answerConnection(page, 'appLevelPolling');
    await page.goto(AGENT_TAB);

    const group = tab(page).getByRole('radiogroup', { name: 'Board trigger mode' });
    await expect(group.getByRole('radio', { name: 'Polling' })).toBeChecked();
    await expect(group.getByRole('radio', { name: 'Webhook' })).toBeVisible();
    await expect(tab(page).getByText('Delivered by the app; this board needs no webhook of its own.')).toBeVisible();
  });

  test('TC-5.4: a Polling side whose registration was rate limited still offers Webhook and says why it failed', async ({
    page,
  }) => {
    await answerConnection(page, 'lastFailure');
    await page.goto(AGENT_TAB);

    const group = tab(page).getByRole('radiogroup', { name: 'Board trigger mode' });
    await expect(group.getByRole('radio', { name: 'Webhook' })).toBeVisible();
    await expect(group.getByRole('radio', { name: 'Polling' })).toBeChecked();
    await expect(tab(page).getByText(/Last webhook setup failed: .+ is limiting requests\./)).toBeVisible();
    await expect(tab(page).getByText('Try again in a few minutes, or use Polling.')).toBeVisible();
  });
});

test.describe('BR-27: a save that fails for any other reason', () => {
  test('TC-27.8: a network failure on the save shows "Something went wrong. Try again." and the saved mode again', async ({
    page,
  }) => {
    await seedShell(page, 'webhookSaveFailsOnce');
    await offerBothModes(page);
    // Only the save fails, at the network: every read still answers.
    await page.addInitScript(() => {
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const req = input instanceof Request ? input : undefined;
        const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
        const url = new URL(req ? req.url : String(input), window.location.href);
        if (method === 'PATCH' && /^\/api\/projects\/[^/]+$/.test(url.pathname)) throw new TypeError('Failed to fetch');
        return original(input, init);
      };
    });
    await page.goto(AGENT_TAB);

    const group = tab(page).getByRole('radiogroup', { name: 'Board trigger mode' });
    await expect(group.getByRole('radio', { name: 'Polling' })).toBeChecked();
    // A click, not `check()`: the pick reverts as soon as the save fails.
    await group.getByRole('radio', { name: 'Webhook' }).click();

    await expect(tab(page).getByText('Something went wrong. Try again.')).toBeVisible();
    await expect(group.getByRole('radio', { name: 'Polling' })).toBeChecked();
    await expect(group.getByRole('radio', { name: 'Webhook' })).not.toBeChecked();
  });
});

test.describe('BR-29: a Webhook side being re-checked', () => {
  const checking = (page: Page) => tab(page).getByText('Checking the webhook…');

  test('TC-29.1: while the hook is checked the side says so with no warning, then it settles', async ({ page }) => {
    // The mock answers "pending" for the first two reads of the connection, then "registered"; the page asks again every 5 s.
    await seedShell(page, 'webhookPending');
    await offerBothModes(page);
    await page.goto(AGENT_TAB);

    const board = tab(page).getByRole('radiogroup', { name: 'Board trigger mode' });
    await expect(board.getByRole('radio', { name: 'Webhook' })).toBeChecked();
    // Under the row and as the value of "Last event".
    await expect(checking(page)).toHaveCount(2);
    await expect(tab(page).getByText(/^No webhook on /)).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Switch to polling' })).toHaveCount(0);

    await expect(checking(page)).toHaveCount(0, { timeout: 20_000 });
    await expect(tab(page).getByText(/^No webhook on /)).toHaveCount(0);
    await expect(tab(page).getByText('Last event', { exact: true })).toBeVisible();
  });

  test('TC-29.3: only the Webhook side of a mixed project shows "Checking the webhook…"', async ({ page }) => {
    await seedShell(page, 'webhookMixed');
    const mixed = triggerSideFixtures['mixed'];
    if (!mixed) throw new Error('no per-side fixture named mixed');
    await answerJson(page, [
      {
        path: CONNECTION_PATH,
        body: { ...mixed, registration: { status: 'pending', reason: null, checkedAt: null } },
      },
    ]);
    await page.goto(AGENT_TAB);

    await expect(tab(page).getByRole('radiogroup', { name: 'Repository trigger mode' })).toBeVisible();
    // The board's two lines only; the Polling repository shows nothing new.
    await expect(checking(page)).toHaveCount(2);
    await expect(
      tab(page).getByRole('radiogroup', { name: 'Repository trigger mode' }).getByRole('radio', { name: 'Polling' }),
    ).toBeChecked();
    await expect(tab(page).getByText(/^No webhook on /)).toHaveCount(0);
  });
});
