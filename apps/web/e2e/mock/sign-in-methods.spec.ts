import { expect, test, type Page } from '@playwright/test';
import { seedProfile, startSignedOut } from './mock';

/*
 * The sign-in page's methods on the mocked API (spec "E2E requirements": BR-40 boundary cases). `GET /api/auth-methods`
 * answers GitHub alone under `sign-in-no-oidc`, and GitHub plus the configured OIDC providers under
 * `sign-in-several-oidc` (src/mocks/msw/profile.ts `applyProfileScenario`). The local spec covers the real issuer.
 */
test.describe.configure({ timeout: 60_000 });

/** Every sign-in control on the page: the GitHub one is a link, an OIDC provider's is a button. */
async function signInControls(page: Page): Promise<string[]> {
  const links = await page.getByRole('link', { name: /^Sign in with / }).allInnerTexts();
  const buttons = await page.getByRole('button', { name: /^Sign in with / }).allInnerTexts();
  return [...links, ...buttons].map((t) => t.trim());
}

test.describe('BR-40: Sign-in page methods', () => {
  test('TC-40.2: with no OIDC provider configured only "Sign in with GitHub" shows', async ({ page }) => {
    await startSignedOut(page);
    await seedProfile(page, 'sign-in-no-oidc');
    await page.goto('/sign-in');
    await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
    expect(await signInControls(page)).toEqual(['Sign in with GitHub']);
  });

  test('TC-40.3: with OIDC providers configured the page shows one button per provider with its name, plus GitHub', async ({
    page,
  }) => {
    await startSignedOut(page);
    await seedProfile(page, 'sign-in-several-oidc');
    await page.goto('/sign-in');
    await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in with Acme SSO' })).toBeVisible();
    expect((await signInControls(page)).sort()).toEqual(['Sign in with Acme SSO', 'Sign in with GitHub']);
  });
});
