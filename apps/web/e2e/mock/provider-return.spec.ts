import { expect, test } from '@playwright/test';
import { projectConnectionItems } from '../../src/mocks/dto/connections';
import { INVOICER_API, ORG, answerJson, seedAgents, setProjectConnectionsScenario } from './mock';

/*
 * The landing page for a provider that hands its result back in the address fragment (Trello's token), on the mocked
 * API (issue 401, ADR-0105). Provider user mapping (issue 440) removed the fragment-return callback: the page
 * removes the fragment from the address, sends no request and says there is nothing to finish. A link return address
 * is not found either (BR-23).
 */
const TOKEN = 'b'.repeat(64);

test('TC-23.3: a link return address is not found and sends no account-link request', async ({ page }) => {
  const urls: string[] = [];
  page.on('request', (req) => urls.push(req.url()));
  await page.goto(`/provider-return/link/jira?state=S1#token=${TOKEN}`);
  await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
  expect(urls.filter((u) => u.includes('/linked-accounts'))).toEqual([]);
});

test('opened with no token the page says there is nothing to finish and offers the way back', async ({ page }) => {
  await page.goto('/provider-return/connect/trello?state=S2');
  await expect(page.getByRole('heading', { name: 'Nothing to finish' })).toBeVisible();
  await page.getByRole('link', { name: 'Back to Agent Desk' }).click();
  await expect(page).not.toHaveURL(/provider-return/);
});

test('a connect return with a token shows nothing to finish, sends no request and scrubs the token from the address', async ({
  page,
}) => {
  const urls: string[] = [];
  const bodies: { url: string; body: string }[] = [];
  page.on('request', (req) => {
    urls.push(req.url());
    if (req.method() === 'POST') bodies.push({ url: req.url(), body: req.postData() ?? '' });
  });
  await page.goto(`/provider-return/connect/trello?state=S3#token=${TOKEN}`);
  await expect(page.getByRole('heading', { name: 'Nothing to finish' })).toBeVisible();
  await expect(page).toHaveURL(/\/provider-return\/connect\/trello$/);
  expect(page.url()).not.toContain(TOKEN);
  expect(urls.filter((u) => u.includes(TOKEN))).toEqual([]);
  expect(bodies.filter((b) => b.url.includes('/callback') || b.body.includes(TOKEN))).toEqual([]);
});

test('a connect return the provider used to be refused for also shows nothing to finish and offers the way back', async ({
  page,
}) => {
  const callbacks: string[] = [];
  page.on('request', (req) => {
    if (req.url().includes('/callback')) callbacks.push(req.url());
  });
  await page.goto(`/provider-return/connect/trello?state=S4#token=${TOKEN}`);
  await expect(page.getByRole('heading', { name: 'Nothing to finish' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Back to Agent Desk' })).toBeVisible();
  expect(callbacks).toEqual([]);
  expect(page.url()).not.toContain(TOKEN);
});

/*
 * BR-3, mocked: where the provider's install sends the browser back to, the project's Connections page. The API
 * finishes the install and redirects with `connected=<provider>` (or `connectError=<provider>` and a support
 * reference when it was cancelled or refused), so the stubbed return address is that address.
 */
const CONNECTIONS = `/o/${ORG}/p/${INVOICER_API}/desk/connections`;

test('TC-3.1: after the install the Connections page shows the new GitHub connection, working, with the key as set', async ({
  page,
}) => {
  const connection = {
    ...projectConnectionItems.githubRepositoryOnly,
    accountName: 'acme',
    displayValues: [
      { label: 'App ID', value: '12345' },
      { label: 'App slug', value: 'my-app' },
      { label: 'Private key', value: 'set' },
    ],
  };
  await answerJson(page, [{ path: `/api/projects/${INVOICER_API}/connections$`, body: [connection] }]);
  await page.goto(`${CONNECTIONS}?connected=github`);

  await expect(page).toHaveURL(new RegExp(`${CONNECTIONS}\\?connected=github$`));
  await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
  await expect(page.getByText('Connected GitHub.')).toBeVisible();
  const row = page
    .getByRole('region', { name: 'Connectors list' })
    .getByRole('listitem', { name: 'GitHub connection' });
  await expect(row).toContainText('acme');
  await expect(row).toContainText('Working');
  await expect(row).toContainText('App ID: 12345');
  await expect(row).toContainText('App slug: my-app');
  await expect(row).toContainText('Private key: set');
  await expect(page.locator('body')).not.toContainText('PRIVATE KEY');
});

test('TC-3.2: a cancelled install says nothing was changed, with the request id, and Back to Connections adds no connection', async ({
  page,
}) => {
  await setProjectConnectionsScenario(page, 'no-plugin');
  // The seeded agent would sit in the merged list: the case is about the connections only.
  await seedAgents(page, 'agentsEmpty');
  await page.goto(`${CONNECTIONS}?connectError=github&requestId=req-7f3a`);

  const banner = page.getByRole('alert').filter({ hasText: 'GitHub was not connected' });
  await expect(banner).toContainText('The install was cancelled or GitHub refused it. Nothing was changed.');
  await expect(banner).toContainText('If another tab is still waiting for GitHub, go back to the details there');
  await expect(banner).toContainText('Request ID: req-7f3a');
  await banner.getByRole('link', { name: 'Back to Connections' }).click();

  await expect(page).toHaveURL(new RegExp(`${CONNECTIONS}$`));
  await expect(page.getByText('GitHub was not connected')).toHaveCount(0);
  await expect(page.getByText('No connectors yet')).toBeVisible();
  await expect(page.getByRole('listitem', { name: 'GitHub connection' })).toHaveCount(0);
});
