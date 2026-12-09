import { expect, test, type Page } from '@playwright/test';
import { IDLE_RUN, INVOICER_API, ORG } from './mock';

/*
 * The Profile page on the mocked API (spec "E2E requirements": BR-23). Profile lists sign-in methods only; account
 * linking is gone, and no project page asks the person to link an account. The mock's signed-in member has no provider
 * account mapped.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US' });

async function expectNoLinking(page: Page): Promise<void> {
  await expect(page.getByText(/^Link your .+ account$/)).toHaveCount(0);
  await expect(page.getByRole('button', { name: /^(Link|Unlink)\b/ })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /^Link\b/ })).toHaveCount(0);
}

test.describe('BR-23: Profile has no linked accounts', () => {
  test('TC-23.1: Profile shows only Sign-in methods, each Added or Not added with Remove or Add, and no linking', async ({
    page,
  }) => {
    await page.goto('/profile');
    await expect(page.getByRole('heading', { level: 1, name: 'Profile' })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2 })).toHaveText(['Sign-in methods']);
    const methods = page.getByRole('region', { name: 'Sign-in methods' }).getByRole('listitem');
    await expect(methods.first()).toBeVisible();
    const rows = await methods.count();
    for (let i = 0; i < rows; i++) {
      const row = methods.nth(i);
      await expect(row.getByText(/^(Added|Not added)$/)).toHaveCount(1);
      await expect(row.getByRole('button', { name: /^(Remove|Add|Adding…)$/ })).toHaveCount(1);
    }
    await expect(page.getByText(/linked account/i)).toHaveCount(0);
    await expectNoLinking(page);
  });

  test('TC-23.2: with no mapped provider account the project runs page, a run list and a run detail show no "Link your" banner', async ({
    page,
  }) => {
    await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs`);
    await expect(page.getByRole('heading', { level: 1, name: 'Runs' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Run results' })).toBeVisible();
    await expectNoLinking(page);

    await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs?filter=ended`);
    await expect(page.getByRole('region', { name: 'Run results' })).toBeVisible();
    await expectNoLinking(page);

    await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs/${IDLE_RUN}`);
    await expect(page.getByRole('complementary', { name: 'Run context' })).toBeVisible();
    await expectNoLinking(page);
  });
});
