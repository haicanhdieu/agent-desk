import { expect, test } from '@playwright/test';

/*
 * The landing page for a provider that hands its result back in the address fragment (Trello's token), on the mocked
 * API (issue 401, ADR-0045 G2). Provider user mapping (issue 440) removed the fragment-return callback: the page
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
