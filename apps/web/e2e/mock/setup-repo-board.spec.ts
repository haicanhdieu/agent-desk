import { expect, test, type Locator, type Page } from '@playwright/test';
import { ORG, openAgentDestination, setProjectConnectionsScenario } from './mock';

/*
 * The new-project wizard's first step, mocked (BR-22). The step asks for the project's name only: the repository and the
 * board are connected after the project exists, on its Repository and board page, from the plugins the project connects
 * on its Connections page.
 */
test.use({ timezoneId: 'UTC', locale: 'en-US' });

/** The org has no connection yet, so the new project sees none (the mock shows every project the org's seeded ones otherwise). */
async function openWizard(page: Page): Promise<void> {
  await setProjectConnectionsScenario(page, 'no-plugin');
  await page.goto(`/o/${ORG}/projects`);
  await page.getByRole('link', { name: 'New project' }).click();
  await expect(page.getByRole('heading', { name: 'Name your project', level: 1 })).toBeVisible();
}

async function createProject(page: Page, name: string): Promise<void> {
  await page.getByRole('textbox', { name: 'Project name' }).fill(name);
  await page.getByRole('button', { name: 'Create project' }).click();
}

const connectionsUrl = new RegExp(`/o/${ORG}/p/[0-9a-f-]+/desk/connections$`);
const repoBoardUrl = new RegExp(`/o/${ORG}/p/[0-9a-f-]+/desk/agent\\?tab=github$`);

/** A new project opens on Connections (BR-19); Repository and board is one click away in the project menu (client-side: a reload reseeds the store). */
async function openRepoBoard(page: Page): Promise<void> {
  await expect(page).toHaveURL(connectionsUrl);
  await openAgentDestination(page, 'Repository and board');
  await expect(page).toHaveURL(repoBoardUrl);
}

const section = (page: Page, name: 'Repository' | 'Board'): Locator =>
  page
    .getByRole('main')
    .locator('section')
    .filter({ has: page.getByRole('heading', { level: 2, name, exact: true }) });

test.describe('BR-22: a new project is created with no repository and no board', () => {
  test('TC-22.1: the wizard has no repository or board step, and creating opens Connections, and Repository and board has both sections asking for a plugin', async ({
    page,
  }) => {
    await openWizard(page);
    await expect(page.getByText('Step 1 of 5')).toBeVisible();
    await expect(page.getByRole('radiogroup', { name: 'Repository' })).toHaveCount(0);
    await expect(page.getByRole('radiogroup', { name: 'Board' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Connect a repository' })).toHaveCount(0);
    await expect(page.getByRole('listitem').filter({ hasText: 'Connect repository' })).toHaveCount(0);

    await createProject(page, 'demo');
    await openRepoBoard(page);
    await expect(section(page, 'Repository').getByText('Connect a repository plugin first.')).toBeVisible();
    await expect(section(page, 'Repository').getByRole('link', { name: 'Open Connections' })).toBeVisible();
    await expect(section(page, 'Board').getByText('Connect a board plugin first.')).toBeVisible();
    await expect(section(page, 'Board').getByRole('link', { name: 'Open Connections' })).toBeVisible();
  });

  test('TC-22.2: Open Connections in the Repository section opens the Connections page of the new project', async ({
    page,
  }) => {
    await openWizard(page);
    await createProject(page, 'demo');
    await openRepoBoard(page);
    const id = /\/p\/([0-9a-f-]+)\//.exec(page.url())?.[1];
    expect(id).toBeDefined();

    await section(page, 'Repository').getByRole('link', { name: 'Open Connections' }).click();

    await expect(page).toHaveURL(new RegExp(`/o/${ORG}/p/${id}/desk/connections$`));
    await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  });
});
