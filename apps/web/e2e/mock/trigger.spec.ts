import { expect, test, type Page } from '@playwright/test';
import { INVOICER_API, ORG, answerJson, seedShell } from './mock';

/** The Board section: a shared connection repeats the trigger switch under Repository, so queries name one side. */
const boardSection = (page: Page) =>
  page.locator('section').filter({ has: page.getByRole('heading', { level: 2, name: 'Board', exact: true }) });

test('switch the trigger from webhook to polling every 5 min', async ({ page }) => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/agent?tab=github`);
  const connection = boardSection(page);
  await expect(connection.getByRole('radio', { name: 'Webhook' })).toBeChecked();

  await connection.getByRole('radio', { name: 'Polling' }).check();
  await expect(connection.getByRole('radio', { name: 'Polling' })).toBeChecked();
  // Polling starts at the default interval, 5 min.
  await expect(
    connection.getByRole('radiogroup', { name: 'Check every' }).getByRole('radio', { name: '5 min', exact: true }),
  ).toBeChecked();
  // The side menu keeps the status text in the tooltip of the connected dot.
  await expect(
    page
      .getByRole('navigation', { name: 'Project menu' })
      .getByRole('region', { name: 'Repository' })
      .getByRole('img', { name: 'Connected' }),
  ).toHaveAttribute('title', 'Polling every 5 min');

  // Saved on the server: the project list shows the new trigger.
  await page.getByRole('link', { name: 'Agent Desk, all projects' }).click();
  const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'invoicer-api', exact: true }) });
  await expect(row).toContainText('Polling every 5 min');
});

const AGENT_TAB = `/o/${ORG}/p/${INVOICER_API}/desk/agent?tab=github`;
const tab = (page: Page) => page.getByRole('region', { name: 'Repository and board' });

/** The save of a side goes to the project's PATCH route; the reads keep answering from the mock. */
const PROJECT_PATH = '^/api/projects/[^/]+$';

test.describe('BR-5: a side on a ready connection offers both modes and keeps what was saved', () => {
  test('a Webhook side on a ready connection switches to Polling and back to Webhook', async ({ page }) => {
    await seedShell(page, 'webhookReady');
    await page.goto(AGENT_TAB);

    const group = tab(page).getByRole('radiogroup', { name: 'Board trigger mode' });
    await expect(group.getByRole('radio', { name: 'Webhook' })).toBeChecked();
    await expect(group.getByRole('radio', { name: 'Webhook' })).toBeEnabled();
    // No registration state any more: nothing says a hook is being set up, checked or failed.
    await expect(
      tab(page).getByText(/Setting up the webhook|Checking the webhook|Last webhook setup failed/),
    ).toHaveCount(0);

    await group.getByRole('radio', { name: 'Polling' }).click();
    await expect(group.getByRole('radio', { name: 'Polling' })).toBeChecked();
    await group.getByRole('radio', { name: 'Webhook' }).click();
    await expect(group.getByRole('radio', { name: 'Webhook' })).toBeChecked();
    await expect(group.getByRole('radio', { name: 'Polling' })).not.toBeChecked();
  });
});

test.describe('BR-12: a refused Webhook save keeps the saved mode', () => {
  test('TC-12.1: the refusal on the side says to configure the webhook first, and the saved mode shows again', async ({
    page,
  }) => {
    await seedShell(page, 'webhookMixed');
    // The API refuses Webhook on a connection that is not ready with a 400 that names the side's field.
    await answerJson(page, [
      {
        method: 'PATCH',
        path: PROJECT_PATH,
        status: 400,
        body: {
          type: 'https://agentdesk.dev/problems/validation',
          title: 'Webhook is not configured',
          status: 400,
          errors: [{ pointer: '/codeTriggerMode', detail: 'webhook_not_configured', reason: 'webhook_not_configured' }],
        },
      },
    ]);
    await page.goto(AGENT_TAB);

    const group = tab(page).getByRole('radiogroup', { name: 'Repository trigger mode' });
    await expect(group.getByRole('radio', { name: 'Polling' })).toBeChecked();
    // A click, not `check()`: the pick reverts as soon as the save is refused.
    await group.getByRole('radio', { name: 'Webhook' }).click();

    await expect(
      tab(page).getByText('Webhook is not configured for this connection yet. Configure it first, or use Polling.'),
    ).toBeVisible();
    await expect(group.getByRole('radio', { name: 'Polling' })).toBeChecked();
    await expect(group.getByRole('radio', { name: 'Webhook' })).not.toBeChecked();
  });
});

test.describe('BR-27: a save that fails for any other reason', () => {
  test('TC-27.8: a network failure on the save shows "Something went wrong. Try again." and the saved mode again', async ({
    page,
  }) => {
    await seedShell(page, 'webhookMixed');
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

    const group = tab(page).getByRole('radiogroup', { name: 'Repository trigger mode' });
    await expect(group.getByRole('radio', { name: 'Polling' })).toBeChecked();
    // A click, not `check()`: the pick reverts as soon as the save fails.
    await group.getByRole('radio', { name: 'Webhook' }).click();

    await expect(tab(page).getByText('Something went wrong. Try again.')).toBeVisible();
    await expect(group.getByRole('radio', { name: 'Polling' })).toBeChecked();
    await expect(group.getByRole('radio', { name: 'Webhook' })).not.toBeChecked();
  });
});
