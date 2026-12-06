import { expect, test } from '@playwright/test';

/*
 * The landing page for a provider that hands its result back in the address fragment (Trello's token), on the mocked
 * API (issue 401, ADR-0045 G2). The page reads the fragment, removes it from the address, posts it in a request body
 * and moves on to the page the API names. The mock answers every link with a new account at the provider.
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
  await expect(page.getByText('Linked @jira-account-2')).toBeVisible();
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
