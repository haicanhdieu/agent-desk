import { expect, test } from '@playwright/test';
import { answerRequest } from './mock';

/*
 * The landing page for a provider that hands its result back in the address fragment (Trello's token), on the mocked
 * API (issue 401, ADR-0045 G2). The page reads the fragment, removes it from the address, posts it in a request body
 * and moves on to the page the API names. The mock answers a link with a Profile address that names a new account,
 * but the page load that follows reseeds the mocked store, so the banner is the plain "Linked" (the name is shown only
 * for an account the person owns).
 */
const TOKEN = 'b'.repeat(64);

test('a link return finishes from the fragment, never sends the token in a URL and lands on Profile', async ({
  page,
}) => {
  const urls: string[] = [];
  const bodies: string[] = [];
  page.on('request', (req) => {
    urls.push(req.url());
    if (req.method() === 'POST') bodies.push(req.postData() ?? '');
  });
  await page.goto(`/provider-return/link/jira?state=S1#token=${TOKEN}`);
  await expect(page.getByRole('heading', { level: 1, name: 'Profile' })).toBeVisible();
  await expect(page.getByText('Linked', { exact: true })).toBeVisible();
  expect(page.url()).not.toContain(TOKEN);
  expect(urls.filter((u) => u.includes(TOKEN))).toEqual([]);
  expect(bodies.some((b) => b.includes(TOKEN))).toBe(true);
});

test('opened with no token the page says there is nothing to finish and offers the way back', async ({ page }) => {
  await page.goto('/provider-return/link/jira?state=S2');
  await expect(page.getByRole('heading', { name: 'Nothing to finish' })).toBeVisible();
  await page.getByRole('link', { name: 'Back to Profile' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Profile' })).toBeVisible();
});

test('a connect return finishes from the fragment, keeps the token out of every URL and leaves the landing page', async ({
  page,
}) => {
  const urls: string[] = [];
  const bodies: { url: string; body: string }[] = [];
  page.on('request', (req) => {
    urls.push(req.url());
    if (req.method() === 'POST') bodies.push({ url: req.url(), body: req.postData() ?? '' });
  });
  await page.goto(`/provider-return/connect/trello?state=S3#token=${TOKEN}`);
  await expect(page).not.toHaveURL(/provider-return/);
  expect(page.url()).not.toContain(TOKEN);
  expect(urls.filter((u) => u.includes(TOKEN))).toEqual([]);
  expect(bodies.some((b) => b.url.includes('/api/connections/trello/callback') && b.body.includes(TOKEN))).toBe(true);
});

test('a connect return the API refuses shows that the connection was not finished and offers the way back', async ({
  page,
}) => {
  await answerRequest(page, {
    method: 'POST',
    path: '/api/connections/trello/callback$',
    times: 1,
    problem: { status: 400, title: 'Bad request', detail: 'The state has expired.' },
  });
  await page.goto(`/provider-return/connect/trello?state=S4#token=${TOKEN}`);
  await expect(page.getByRole('heading', { name: 'The connection was not finished' })).toBeVisible();
  await expect(page.getByRole('alert')).toContainText('refused or has expired');
  await expect(page.getByRole('link', { name: 'Back to Agent Desk' })).toBeVisible();
  expect(page.url()).toContain('/provider-return/connect/trello');
  expect(page.url()).not.toContain(TOKEN);
});

test('a link return the API refuses shows that the account link was not finished', async ({ page }) => {
  await answerRequest(page, {
    method: 'POST',
    path: '/api/me/linked-accounts/jira/callback$',
    times: 1,
    problem: { status: 403, title: 'Forbidden' },
  });
  await page.goto(`/provider-return/link/jira?state=S5#token=${TOKEN}`);
  await expect(page.getByRole('heading', { name: 'The account link was not finished' })).toBeVisible();
});
