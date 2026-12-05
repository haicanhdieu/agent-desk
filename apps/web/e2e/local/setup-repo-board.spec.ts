import { randomBytes } from 'node:crypto';
import { expect, test, type Page } from '@playwright/test';
import {
  API,
  REPO_RADIO,
  asPlatformAdmin,
  connectFake,
  connectFakeBoard,
  continueAgentStep,
  createOrg,
  inviteAndSignIn,
  openAgent,
  walkSetupSteps,
} from './helpers';

/*
 * Project setup step 1 against the stack's fake plugins (`fake`: code and board; `fake-board`: board only): a project
 * with a repository and a board from two providers (BR-8, TC-8.1) and one with both on the same connection (BR-9,
 * TC-9.1). Cases are in the spec's `## E2E requirements`. BR-28 (TC-28.1) is covered by `run.spec.ts` unchanged.
 */

test.describe.configure({ timeout: 300_000 });

/** A new org with the signed-in page as its owner. */
async function newOwner(page: Page): Promise<string> {
  const handle = `e2e-${randomBytes(4).toString('hex')}`;
  const pa = await asPlatformAdmin();
  try {
    const org = await createOrg(pa, `E2E ${handle}`, handle);
    await inviteAndSignIn(page, pa, org.id, handle, 'owner', { type: 'org' });
  } finally {
    await pa.dispose();
  }
  await page.goto('/');
  await expect(page).toHaveURL(new RegExp(`/o/${handle}/projects$`));
  return handle;
}

const repoGroup = (page: Page) => page.getByRole('region', { name: 'Repository' });
const boardGroup = (page: Page) => page.getByRole('region', { name: 'Board' });

async function openStep1(page: Page, handle: string) {
  await page.goto(`/o/${handle}/projects/new/repo`);
  await expect(page.getByRole('heading', { name: 'Connect a repository and a board', level: 1 })).toBeVisible();
}

/** Press Continue on step 1, then walk the agent step and the rest to "Go to runs"; returns the project id. */
async function finishSetup(page: Page): Promise<string> {
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Add your agent', level: 1 })).toBeVisible();
  await page.getByRole('radio', { name: 'Claude Code', exact: true }).check();
  await page.getByRole('textbox', { name: 'Token' }).fill(`sk-ant-e2e-${randomBytes(8).toString('hex')}`);
  await continueAgentStep(page);
  await walkSetupSteps(page);
  await page.getByRole('link', { name: 'Go to runs' }).click();
  await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
  const projectId = /\/p\/([0-9a-f-]+)\/runs$/.exec(page.url())?.[1];
  expect(projectId, page.url()).toBeTruthy();
  return projectId ?? '';
}

/** The value next to a "Connection" term on the Repository and board destination: the first is the repository's. */
const connectionValue = (page: Page, which: 0 | 1) =>
  page
    .getByRole('region', { name: 'Repository and board' })
    .locator('dt', { hasText: 'Connection' })
    .nth(which)
    .locator('xpath=following::dd[1]');

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

test('TC-8.1: a repository from fake and a board from fake-board make one project that shows both with their providers', async ({
  page,
}) => {
  const handle = await newOwner(page);
  const code = await connectFake(page, 'token');
  const board = await connectFakeBoard(page);
  await openStep1(page, handle);

  // The repository is picked on the `fake` connection (the only one that offers code).
  await expect(repoGroup(page).getByRole('combobox', { name: 'Connection' })).toHaveValue(code.id);
  await repoGroup(page).getByRole('radio', { name: REPO_RADIO }).check();

  // The board comes from `fake-board`.
  await boardGroup(page)
    .getByRole('combobox', { name: 'Connection' })
    .selectOption({ label: `Fake Board · ${board.accountName}` });
  await boardGroup(page).getByRole('radio', { name: REPO_RADIO }).check();

  const projectId = await finishSetup(page);
  await openAgent(page, handle, projectId, 'github');
  await expect(connectionValue(page, 0)).toContainText(`Fake · ${code.accountName}`);
  await expect(connectionValue(page, 1)).toContainText(`Fake Board · ${board.accountName}`);
});

test('TC-9.1: one fake connection that offers code and board is the default for both and the project shows both on it', async ({
  page,
}) => {
  const handle = await newOwner(page);
  const both = await connectFake(page, 'token');
  await openStep1(page, handle);

  await expect(repoGroup(page).getByRole('combobox', { name: 'Connection' })).toHaveValue(both.id);
  await expect(boardGroup(page).getByRole('combobox', { name: 'Connection' })).toHaveValue(both.id);
  await repoGroup(page).getByRole('radio', { name: REPO_RADIO }).check();
  await boardGroup(page).getByRole('radio', { name: REPO_RADIO }).check();

  const projectId = await finishSetup(page);
  await openAgent(page, handle, projectId, 'github');
  await expect(connectionValue(page, 0)).toContainText(`Fake · ${both.accountName}`);
  await expect(connectionValue(page, 1)).toContainText(`Fake · ${both.accountName}`);
});
