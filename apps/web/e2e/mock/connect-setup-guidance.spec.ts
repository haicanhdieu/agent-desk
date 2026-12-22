import { expect, test, type Locator, type Page } from '@playwright/test';
import { providerFixtures } from '../../src/mocks/dto/providers';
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
