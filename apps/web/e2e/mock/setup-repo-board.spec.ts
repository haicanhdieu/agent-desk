import { expect, test, type Page } from '@playwright/test';
import type { ProjectConnectionDto, ProviderDto } from '@agentdesk/contracts';
import { ids } from '../../src/mocks/dto/ids';
import { triggerSideFixtures } from '../../src/mocks/dto/projects';
import { providerFixtures } from '../../src/mocks/dto/providers';
import { ORG, answerJson, pickRepoAndBoard, setSetupScenario } from './mock';

const STEP_1 = `/o/${ORG}/projects/new/repo`;

async function openStep1(page: Page) {
  await page.goto(STEP_1);
  await expect(page.getByRole('heading', { name: 'Connect a repository and a board', level: 1 })).toBeVisible();
}

/**
 * The mock lists every repository and board with `triggerModes: ['polling']` and every connection with
 * `webhook.available: false`. The cases below are about connections that can carry a hook, so the connection list says
 * they can (per-target delivery) and each repository and board it lists offers both modes.
 */
async function offerWebhook(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const response = await original(input, init);
      const req = input instanceof Request ? input : undefined;
      const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
      const path = new URL(req ? req.url : String(input), window.location.href).pathname;
      const isList = path === '/api/connections';
      const isItems = /^\/api\/connections\/[^/]+\/(repos|boards)$/.test(path);
      if (method !== 'GET' || !(isList || isItems)) return response;
      const body: unknown = await response.clone().json();
      const change = (row: object) =>
        isList
          ? { ...row, webhook: { delivery: 'per_target', available: true, reason: null } }
          : { ...row, triggerModes: ['webhook', 'polling'] };
      const changed = Array.isArray(body)
        ? body.map(change)
        : { ...(body as { items: object[] }), items: (body as { items: object[] }).items.map(change) };
      return new Response(JSON.stringify(changed), {
        status: response.status,
        headers: { 'content-type': 'application/json' },
      });
    };
  });
}

const repoGroup = (page: Page) => page.getByRole('region', { name: 'Repository' });
const boardGroup = (page: Page) => page.getByRole('region', { name: 'Board' });
test.describe('BR-7: project pickers filter by capability', () => {
  test('TC-7.1: the Repository picker lists only the code-capable connection and the Board picker only the board-capable one', async ({
    page,
  }) => {
    await setSetupScenario(page, 'setup-split-connections');
    await openStep1(page);

    const repoOptions = repoGroup(page).getByRole('combobox', { name: 'Connection' }).getByRole('option');
    await expect(repoOptions).toHaveText(['GitHub · harbor-labs']);
    const boardOptions = boardGroup(page).getByRole('combobox', { name: 'Connection' }).getByRole('option');
    await expect(boardOptions).toHaveText(['Jira · harbor-labs.atlassian.net']);
  });

  test('TC-7.2: a repository without a board shows "Pick a board." and does not advance', async ({ page }) => {
    await setSetupScenario(page, 'setup-split-connections');
    await openStep1(page);

    await repoGroup(page).getByRole('radio', { name: 'harbor-labs/invoicer-api' }).check();
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(boardGroup(page).getByText('Pick a board.')).toBeVisible();
    await expect(page.getByText('Pick a repository.')).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`${STEP_1}$`));
  });

  test('TC-7.3: a board without a repository shows "Pick a repository." and does not advance', async ({ page }) => {
    await setSetupScenario(page, 'setup-split-connections');
    await openStep1(page);

    await boardGroup(page).getByRole('radio', { name: 'ACME' }).check();
    await page.getByRole('button', { name: 'Continue' }).click();

    await expect(repoGroup(page).getByText('Pick a repository.')).toBeVisible();
    await expect(page.getByText('Pick a board.')).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`${STEP_1}$`));
  });

  test('TC-7.4: with no board-capable connection the Board group says so, links to Connections and Continue is disabled', async ({
    page,
  }) => {
    await setSetupScenario(page, 'no-board-connection');
    await openStep1(page);

    await expect(boardGroup(page).getByText('No connected tool offers a board.')).toBeVisible();
    await expect(boardGroup(page).getByRole('link', { name: 'Open Connections' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Continue' })).toBeDisabled();
  });
});

test.describe('BR-10: trigger mode follows the board plugin', () => {
  // Per-side trigger mode (BR-3, BR-4, BR-6): each side's group lists what its own repository or board offers, and
  // every group starts on Polling, even when Webhook is offered.
  const boardModes = (page: Page) =>
    boardGroup(page).getByRole('radiogroup', { name: `${modeGroupName} on the board`, exact: true });

  test('TC-10.1: a polling-only board offers only Polling', async ({ page }) => {
    await setSetupScenario(page, 'board-polling-only');
    await openStep1(page);

    await boardGroup(page).getByRole('radio', { name: 'ACME' }).check();
    await expect(boardGroup(page).getByText('Polling', { exact: true })).toBeVisible();
    await expect(boardGroup(page).getByRole('radio', { name: 'Webhook', exact: true })).toHaveCount(0);
  });

  test('TC-10.2: a board that can take a hook offers Webhook and keeps Polling preselected', async ({ page }) => {
    await setSetupScenario(page, 'board-webhook-only');
    await offerWebhook(page);
    await openStep1(page);

    await boardGroup(page).getByRole('radio', { name: 'ACME' }).check();
    await expect(boardModes(page).getByRole('radio', { name: 'Webhook', exact: true })).toBeVisible();
    await expect(boardModes(page).getByRole('radio', { name: 'Polling', exact: true })).toBeChecked();
  });

  test('TC-10.3: a board that offers both modes offers Webhook and Polling', async ({ page }) => {
    await setSetupScenario(page, 'board-both-modes');
    await offerWebhook(page);
    await openStep1(page);

    await boardGroup(page).getByRole('radio', { name: 'sprint' }).check();
    await expect(boardModes(page).getByRole('radio', { name: 'Webhook', exact: true })).toBeVisible();
    await expect(boardModes(page).getByRole('radio', { name: 'Polling', exact: true })).toBeVisible();
  });
});

const modeGroupName = 'How Agent Desk hears about new comments';
const group = (page: Page, suffix = '') =>
  page.getByRole('radiogroup', { name: `${modeGroupName}${suffix}`, exact: true });

/** The provider catalog with a tip and a guide on each provider. */
function catalogWithTips(): ProviderDto[] {
  return providerFixtures.map((p) => ({
    ...p,
    webhookTip: `Tip of ${p.displayName}: allow webhooks in its settings.`,
    docsUrl: `https://docs.example.test/${p.id}/webhooks`,
  }));
}

test.describe('BR-3: setup step 1 mode groups', () => {
  test('TC-3.1: one connection for the repository and the board gives one mode group below both pickers', async ({
    page,
  }) => {
    await offerWebhook(page);
    await openStep1(page);
    await pickRepoAndBoard(page);

    await expect(group(page)).toHaveCount(1);
    await expect(group(page, ' on the repository')).toHaveCount(0);
    await expect(group(page, ' on the board')).toHaveCount(0);
  });

  test('TC-3.2: two connections give a mode group at the end of the Repository section and one in the Board section', async ({
    page,
  }) => {
    await setSetupScenario(page, 'setup-split-connections');
    await offerWebhook(page);
    await openStep1(page);
    await repoGroup(page).getByRole('radio', { name: 'harbor-labs/invoicer-api' }).check();
    await boardGroup(page).getByRole('radio', { name: 'ACME' }).check();

    await expect(repoGroup(page).getByRole('radiogroup', { name: `${modeGroupName} on the repository` })).toBeVisible();
    await expect(boardGroup(page).getByRole('radiogroup', { name: `${modeGroupName} on the board` })).toBeVisible();
    await expect(group(page)).toHaveCount(0);
  });

  test('TC-3.4: a board side with no connection shows no mode group', async ({ page }) => {
    await setSetupScenario(page, 'no-board-connection');
    await offerWebhook(page);
    await openStep1(page);
    await repoGroup(page).getByRole('radio', { name: 'harbor-labs/invoicer-api' }).check();

    await expect(repoGroup(page).getByRole('radiogroup', { name: `${modeGroupName} on the repository` })).toBeVisible();
    await expect(boardGroup(page).getByRole('radiogroup')).toHaveCount(0);
    await expect(group(page, ' on the board')).toHaveCount(0);
  });
});

test.describe('BR-6: Polling is the default', () => {
  test('TC-6.1: Webhook is offered and Polling is the selected mode on every group', async ({ page }) => {
    await offerWebhook(page);
    await openStep1(page);
    await pickRepoAndBoard(page);

    await expect(group(page).getByRole('radio', { name: 'Webhook', exact: true })).toBeVisible();
    await expect(group(page).getByRole('radio', { name: 'Polling', exact: true })).toBeChecked();
  });
});

test.describe('BR-9: the plugin tip and the Setup guide link', () => {
  test('TC-9.2: with two providers each side shows its provider tip and Setup guide link', async ({ page }) => {
    await setSetupScenario(page, 'setup-split-connections');
    await offerWebhook(page);
    await answerJson(page, [{ path: '^/api/providers$', body: catalogWithTips() }]);
    await openStep1(page);
    await repoGroup(page).getByRole('radio', { name: 'harbor-labs/invoicer-api' }).check();
    await boardGroup(page).getByRole('radio', { name: 'ACME' }).check();

    await expect(repoGroup(page).getByText('Tip of GitHub: allow webhooks in its settings.')).toBeVisible();
    await expect(repoGroup(page).getByRole('link', { name: 'Setup guide' })).toHaveAttribute(
      'href',
      'https://docs.example.test/github/webhooks',
    );
    await expect(boardGroup(page).getByText('Tip of Jira: allow webhooks in its settings.')).toBeVisible();
    await expect(boardGroup(page).getByRole('link', { name: 'Setup guide' })).toHaveAttribute(
      'href',
      'https://docs.example.test/jira/webhooks',
    );
  });
});

test.describe('BR-27: the provider refuses Webhook on create', () => {
  test('TC-27.7: the reason block shows under the mode group, nothing navigates and every pick is kept', async ({
    page,
  }) => {
    await offerWebhook(page);
    await answerJson(page, [
      { path: '^/api/providers$', body: catalogWithTips() },
      {
        method: 'POST',
        path: '^/api/projects$',
        status: 400,
        body: {
          type: 'about:blank',
          title: 'Invalid request',
          status: 400,
          errors: [{ pointer: '/triggerMode', detail: 'no_permission', reason: 'no_permission' }],
        },
      },
    ]);
    await openStep1(page);
    await pickRepoAndBoard(page);
    await group(page).getByRole('radio', { name: 'Webhook', exact: true }).check();
    await page.getByRole('button', { name: 'Continue' }).click();

    const alert = page.getByRole('alert').filter({ hasText: 'Could not set up the webhook' });
    await expect(alert).toContainText('the account cannot add webhooks to this board.');
    await expect(alert).toContainText('Reconnect with an account that can, or use Polling.');
    await expect(alert).toContainText('Tip of GitHub: allow webhooks in its settings.');
    await expect(alert.getByRole('link', { name: 'Setup guide' })).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`${STEP_1}$`));
    await expect(repoGroup(page).getByRole('radio', { name: 'harbor-labs/payments-ledger' })).toBeChecked();
    await expect(boardGroup(page).getByRole('radio', { name: 'harbor-labs/invoicer-web' })).toBeChecked();
    await expect(group(page).getByRole('radio', { name: 'Webhook', exact: true })).toBeChecked();
  });
});

test.describe('BR-27: setup step 1 after the project exists (display only)', () => {
  const AFTER_CREATE = `${STEP_1}?project=${ids.project.invoicerApi}`;
  const CONNECTION_PATH = '^/api/projects/[^/]+/connection$';

  function sideFixture(name: string): ProjectConnectionDto {
    const found: ProjectConnectionDto | undefined = triggerSideFixtures[name];
    if (!found) throw new Error(`no per-side fixture named ${name}`);
    return found;
  }

  test('a Webhook side still being checked waits for the first comment and says it is checking', async ({ page }) => {
    await answerJson(page, [
      { path: '^/api/providers$', body: catalogWithTips() },
      { path: CONNECTION_PATH, body: sideFixture('checking') },
    ]);
    await page.goto(AFTER_CREATE);

    await expect(page.getByText('Waiting for the first comment').first()).toBeVisible();
    await expect(page.getByText('Checking the webhook…').first()).toBeVisible();
    await expect(page.getByText('First comment received')).toHaveCount(0);
  });

  test('a registered Webhook side waits for the first comment and says the webhook is set up', async ({ page }) => {
    // A Webhook side whose hook is registered and that has not heard a comment yet.
    await answerJson(page, [
      { path: '^/api/providers$', body: catalogWithTips() },
      {
        path: CONNECTION_PATH,
        body: {
          ...sideFixture('webhookMissing'),
          registration: { status: 'registered', reason: null, checkedAt: null },
        },
      },
    ]);
    await page.goto(AFTER_CREATE);

    await expect(page.getByText('Waiting for the first comment').first()).toBeVisible();
    await expect(page.getByText('Webhook set up. Waiting for the first comment.')).toBeVisible();
    await expect(page.getByText('Setting up webhooks on GitHub')).toBeVisible();
    // The tip shows twice: next to the side's options (BR-9) and in the aside banner (spec UI flow 10).
    await expect(page.getByText('Tip of GitHub: allow webhooks in its settings.')).toHaveCount(2);
  });

  test('a failed Webhook side shows the failure reason, the fix and Setup guide instead of waiting', async ({
    page,
  }) => {
    await answerJson(page, [
      { path: '^/api/providers$', body: catalogWithTips() },
      { path: CONNECTION_PATH, body: sideFixture('webhookMissing') },
    ]);
    await page.goto(AFTER_CREATE);

    await expect(page.getByText(/the account cannot add webhooks to this (board|repository)/)).toBeVisible();
    await expect(page.getByText('Reconnect with an account that can, or use Polling.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Setup guide' }).first()).toBeVisible();
    await expect(page.getByText('Webhook set up. Waiting for the first comment.')).toHaveCount(0);
  });
});
