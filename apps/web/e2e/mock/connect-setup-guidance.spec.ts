import { expect, test, type Locator, type Page } from '@playwright/test';
import { MOCK_PUBLIC_ORIGIN, gitlabWithLinks, providerFixtures } from '../../src/mocks/dto/providers';
import { INVOICER_API, ORG, answerJson } from './mock';

/*
 * Issue #625, mocked: the GitHub App method of the Connect pane shows each field's help straight under it, its links
 * (each in a new tab) and the method's note. The words are data in the mock catalog (src/mocks/dto/providers.ts, the
 * `github` fixture); the real copy lives in the plugin manifests, proved by the manifest tests.
 */
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const CONNECTIONS = `/o/${ORG}/p/${INVOICER_API}/desk/connections`;
const PLUGINS_PATH = '^/api/projects/[^/]+/available-plugins$';

async function openGithubApp(page: Page): Promise<Locator> {
  await answerJson(page, [{ path: PLUGINS_PATH, body: { agents: [], connectors: providerFixtures } }]);
  await page.goto(CONNECTIONS);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Add connector' }).first().click();
  const pane = page.getByRole('complementary');
  await pane.getByRole('radio', { name: 'GitHub', exact: true }).click();
  await pane.getByRole('radio', { name: /GitHub App/ }).check();
  await pane.getByRole('button', { name: 'Continue' }).click();
  await expect(pane.getByLabel('App ID')).toBeVisible();
  return pane;
}

async function expectNewTab(link: Locator, href: string): Promise<void> {
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('href', href);
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', /noopener/);
}

test.describe('GitHub App setup guidance (#625)', () => {
  test('Create GitHub App opens the form for a new App with the Setup URL filled in, for the organization typed', async ({
    page,
  }) => {
    const pane = await openGithubApp(page);
    const back = `${MOCK_PUBLIC_ORIGIN}/api/connections/github/callback`;
    const query = `setup_url=${encodeURIComponent(back)}&contents=write`;
    const create = pane.getByRole('link', { name: 'Create GitHub App' });
    await expectNewTab(create, `https://github.com/settings/apps/new?${query}`);
    await pane.getByLabel('GitHub organization (optional)').fill('harbor-labs');
    await expectNewTab(create, `https://github.com/organizations/harbor-labs/settings/apps/new?${query}`);
    await expect(pane.getByText(back)).toBeVisible();
    await expect(pane.getByRole('button', { name: 'Copy Setup URL' })).toBeVisible();
  });

  test('the App ID shows its help, its link and a further link, each in a new tab', async ({ page }) => {
    const pane = await openGithubApp(page);
    await expect(pane.getByLabel('App ID')).toHaveAccessibleDescription(/The numeric ID of your GitHub App\./);
    await expectNewTab(
      pane.getByRole('link', { name: 'Open GitHub App settings' }),
      'https://github.com/settings/apps',
    );
    await expectNewTab(
      pane.getByRole('link', { name: 'GitHub App quickstart' }),
      'https://docs.github.com/en/apps/quickstart',
    );
  });

  test('the private key file field shows its help and its link in a new tab', async ({ page }) => {
    const pane = await openGithubApp(page);
    await expect(pane.getByText('Upload the .pem file GitHub downloaded.')).toBeVisible();
    await expectNewTab(
      pane.getByRole('link', { name: 'How to generate a private key' }),
      'https://docs.github.com/en/apps/keys',
    );
  });

  test('the method note shows under the fields', async ({ page }) => {
    const pane = await openGithubApp(page);
    await expect(pane.getByText('The App must be installed on the account that owns the repositories.')).toBeVisible();
  });
});

async function openForm(page: Page, provider: string, method: RegExp): Promise<Locator> {
  const connectors = [...providerFixtures.filter((p) => p.id !== 'gitlab'), gitlabWithLinks];
  await answerJson(page, [
    { path: PLUGINS_PATH, body: { agents: [], connectors } },
    { path: '^/api/providers$', body: connectors },
  ]);
  await page.goto(CONNECTIONS);
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'Add connector' }).first().click();
  const pane = page.getByRole('complementary');
  await pane.getByRole('radio', { name: provider, exact: true }).click();
  await pane.getByRole('radio', { name: method }).check();
  await pane.getByRole('button', { name: 'Continue' }).click();
  return pane;
}

test.describe('GitHub and GitLab token form guidance (#625)', () => {
  test('the GitHub personal access token shows its help and its two links, each in a new tab', async ({ page }) => {
    const pane = await openForm(page, 'GitHub', /personal access token/i);
    await expect(pane.getByLabel('Personal access token')).toHaveAccessibleDescription(
      /Paste a GitHub personal access token\./,
    );
    await expectNewTab(
      pane.getByRole('link', { name: 'Create a fine-grained token' }),
      'https://github.com/settings/personal-access-tokens/new',
    );
    await expectNewTab(
      pane.getByRole('link', { name: 'Classic token settings' }),
      'https://github.com/settings/tokens',
    );
  });

  test('the GitLab bot account shows its help and its four links, each in a new tab', async ({ page }) => {
    const pane = await openForm(page, 'GitLab', /Bot account/);
    await expect(pane.getByLabel('Access token')).toHaveAccessibleDescription(
      /Needs the api and write_repository scopes\./,
    );
    await expectNewTab(
      pane.getByRole('link', { name: 'Create a project access token' }),
      'https://docs.gitlab.com/user/project/settings/project_access_tokens/',
    );
    await expectNewTab(
      pane.getByRole('link', { name: 'Create a group access token' }),
      'https://docs.gitlab.com/user/group/settings/group_access_tokens/',
    );
    await expectNewTab(
      pane.getByRole('link', { name: 'Create a service account' }),
      'https://docs.gitlab.com/user/profile/service_accounts/',
    );
    await expectNewTab(
      pane.getByRole('link', { name: 'Create a personal access token' }),
      'https://docs.gitlab.com/user/profile/personal_access_tokens/',
    );
  });

  test('the GitLab personal access token shows its help and its two links, each in a new tab', async ({ page }) => {
    const pane = await openForm(page, 'GitLab', /Personal access token/);
    await expect(pane.getByLabel('Personal access token', { exact: true })).toHaveAccessibleDescription(
      /Needs the api and write_repository scopes\./,
    );
    await expectNewTab(
      pane.getByRole('link', { name: 'Create a personal access token' }),
      'https://gitlab.com/-/user_settings/personal_access_tokens',
    );
    await expectNewTab(
      pane.getByRole('link', { name: 'Personal access token documentation' }),
      'https://docs.gitlab.com/user/profile/personal_access_tokens/',
    );
  });
});
