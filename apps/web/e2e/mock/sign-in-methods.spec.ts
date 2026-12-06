import { expect, test, type Page } from '@playwright/test';
import { seedProfile, startSignedOut } from './mock';

/*
 * The sign-in page's methods on the mocked API (spec "E2E requirements": BR-40 boundary cases). `GET /api/auth-methods`
 * answers GitHub alone under `sign-in-no-oidc`, and GitHub plus the configured OIDC providers under
 * `sign-in-several-oidc` (src/mocks/msw/profile.ts `applyProfileScenario`). The local spec covers the real issuer.
 */
test.describe.configure({ timeout: 60_000 });

/**
 * The page offers exactly these sign-in controls, matched by accessible name (an OIDC button also carries a monogram that
 * is decoration, not part of its name): the GitHub one is a link, an OIDC provider's is a button.
 */
async function expectSignInControls(page: Page, names: string[]): Promise<void> {
  await expect(
    page.getByRole('link', { name: /^Sign in with / }).or(page.getByRole('button', { name: /^Sign in with / })),
  ).toHaveCount(names.length);
  for (const name of names) {
    await expect(
      page.getByRole('link', { name, exact: true }).or(page.getByRole('button', { name, exact: true })),
    ).toHaveCount(1);
  }
}

test.describe('BR-40: Sign-in page methods', () => {
  test('TC-40.2: with no OIDC provider configured only "Sign in with GitHub" shows', async ({ page }) => {
    await startSignedOut(page);
    await seedProfile(page, 'sign-in-no-oidc');
    await page.goto('/sign-in');
    await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
    await expectSignInControls(page, ['Sign in with GitHub']);
  });

  test('TC-40.3: with OIDC providers configured the page shows one button per provider with its name, plus GitHub', async ({
    page,
  }) => {
    await startSignedOut(page);
    await seedProfile(page, 'sign-in-several-oidc');
    await page.goto('/sign-in');
    await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in with Acme SSO' })).toBeVisible();
    await expectSignInControls(page, ['Sign in with Acme SSO', 'Sign in with GitHub']);
  });
});
