import { expect, test, type Page } from '@playwright/test';
import { INVOICER_API, ORG, answerJson, seedShell } from './mock';

/** One side's block; a shared connection puts the same plugin in both, so queries name one side. */
const block = (page: Page, side: 'Repository' | 'Board') => page.getByRole('region', { name: `${side} settings` });

/** Opens one side's Edit pane, where the trigger mode is chosen and saved. */
async function edit(page: Page, side: 'Repository' | 'Board') {
  await block(page, side)
    .getByRole('button', { name: `Edit ${side.toLowerCase()}` })
    .click();
  return page.getByRole('complementary', { name: `Edit ${side.toLowerCase()}` });
}

test('switch the trigger from webhook to polling every 5 min', async ({ page }) => {
  await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/agent?tab=github`);
  await expect(block(page, 'Board').getByText('Webhook', { exact: true })).toBeVisible();

  const pane = await edit(page, 'Board');
  await expect(pane.getByRole('radio', { name: 'Webhook' })).toBeChecked();
  await pane.getByRole('radio', { name: 'Polling' }).check();
  await expect(pane.getByRole('radio', { name: 'Polling' })).toBeChecked();
  // Polling starts at the default interval, 5 min.
  await expect(pane.getByLabel('Check every')).toHaveValue('5 min');
  await pane.getByRole('button', { name: 'Save board' }).click();
  await expect(pane).toHaveCount(0);
  await expect(block(page, 'Board').getByText('Polling every 5 min')).toBeVisible();
  // The repository keeps its own mode (BR-9); switch it too, so both compact surfaces read Polling.
  await expect(block(page, 'Repository').getByText('Webhook', { exact: true })).toBeVisible();
  const repositoryPane = await edit(page, 'Repository');
  await repositoryPane.getByRole('radio', { name: 'Polling' }).check();
  await repositoryPane.getByRole('button', { name: 'Save repository' }).click();
  await expect(repositoryPane).toHaveCount(0);
  await expect(block(page, 'Repository').getByText('Polling every 5 min')).toBeVisible();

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

/** The save of a side goes to the project's PATCH route; the reads keep answering from the mock. */
const PROJECT_PATH = '^/api/projects/[^/]+$';

test.describe('BR-5: a side on a ready connection offers both modes and keeps what was saved', () => {
  test('a Webhook side on a ready connection switches to Polling and back to Webhook', async ({ page }) => {
    await seedShell(page, 'webhookReady');
    await page.goto(AGENT_TAB);

    let pane = await edit(page, 'Board');
    await expect(pane.getByRole('radio', { name: 'Webhook' })).toBeChecked();
    await expect(pane.getByRole('radio', { name: 'Webhook' })).toBeEnabled();
    // No registration state any more: nothing says a hook is being set up, checked or failed.
    await expect(page.getByText(/Setting up the webhook|Checking the webhook|Last webhook setup failed/)).toHaveCount(
      0,
    );

    await pane.getByRole('radio', { name: 'Polling' }).check();
    await pane.getByRole('button', { name: 'Save board' }).click();
    await expect(pane).toHaveCount(0);
    await expect(block(page, 'Board').getByText('Polling every 5 min')).toBeVisible();

    pane = await edit(page, 'Board');
    await expect(pane.getByRole('radio', { name: 'Polling' })).toBeChecked();
    await pane.getByRole('radio', { name: 'Webhook' }).check();
    await expect(pane.getByRole('radio', { name: 'Polling' })).not.toBeChecked();
    await pane.getByRole('button', { name: 'Save board' }).click();
    await expect(pane).toHaveCount(0);
    await expect(block(page, 'Board').getByText('Webhook', { exact: true })).toBeVisible();
  });
});

test.describe('BR-12: a refused Webhook save keeps the saved mode', () => {
  test('TC-12.1: the refusal on the side says to configure the webhook first, and the saved mode still shows', async ({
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
    await expect(block(page, 'Repository').getByText('Polling every 10 min')).toBeVisible();

    const pane = await edit(page, 'Repository');
    await expect(pane.getByRole('radio', { name: 'Polling' })).toBeChecked();
    await pane.getByRole('radio', { name: 'Webhook' }).check();
    await pane.getByRole('button', { name: 'Save repository' }).click();

    await expect(
      pane.getByText('Webhook is not configured for this connection yet. Configure it first, or use Polling.'),
    ).toBeVisible();
    // The pick is kept in the pane; the page keeps the saved mode.
    await expect(pane.getByRole('radio', { name: 'Webhook' })).toBeChecked();
    await expect(block(page, 'Repository').getByText('Polling every 10 min')).toBeVisible();
  });
});

test.describe('BR-27: a save that fails for any other reason', () => {
  test('TC-27.8: a network failure on the save keeps the pick in the pane and the saved mode on the page', async ({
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

    const pane = await edit(page, 'Repository');
    await expect(pane.getByRole('radio', { name: 'Polling' })).toBeChecked();
    await pane.getByRole('radio', { name: 'Webhook' }).check();
    await pane.getByRole('button', { name: 'Save repository' }).click();

    await expect(pane.getByText('Could not save. Your choice is kept; try again.')).toBeVisible();
    await expect(pane.getByRole('radio', { name: 'Webhook' })).toBeChecked();
    await expect(block(page, 'Repository').getByText('Polling every 10 min')).toBeVisible();
  });
});
