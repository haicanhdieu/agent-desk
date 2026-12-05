import { expect, test } from '@playwright/test';
import { seedProfile } from './mock';

/*
 * The Profile page on the mocked API (spec "E2E requirements": BR-18 boundary, BR-21). Seed data: GitHub has two
 * accounts, GitLab none, Jira one. The `profile-empty` scenario has no identity-capable provider;
 * `profile-link-already-yours` answers every link with the account the person already linked.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US' });

test.describe('BR-18: Profile content', () => {
  test('TC-18.2: with no identity-capable provider Profile says there is nothing to link and still shows Sign-in methods', async ({
    page,
  }) => {
    await seedProfile(page, 'profile-empty');
    await page.goto('/profile');
    await expect(page.getByRole('heading', { level: 1, name: 'Profile' })).toBeVisible();
    await expect(page.getByText('Nothing to link yet', { exact: true })).toBeVisible();
    await expect(
      page.getByText('None of the tools connected in your organizations needs a linked account.', { exact: true }),
    ).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'Sign-in methods' })).toBeVisible();
  });
});

test.describe('BR-21: linking an account you already linked', () => {
  test('TC-21.1: a provider with one account offers "Link another" next to its Unlink, with the hint', async ({
    page,
  }) => {
    await page.goto('/profile');
    const jira = page.getByRole('region', { name: 'Jira', exact: true });
    await expect(jira.getByRole('button', { name: /^Unlink @.+ \(Jira\)$/ })).toHaveCount(1);
    await expect(jira.getByRole('button', { name: 'Link another Jira account' })).toBeVisible();
    await expect(
      jira.getByText('Sign out of Jira first, or pick another account there, to link a different one.', {
        exact: true,
      }),
    ).toBeVisible();
  });

  test('TC-21.2: a link that returns an account the person already linked shows "already linked to you" and changes no row', async ({
    page,
  }) => {
    await seedProfile(page, 'profile-link-already-yours');
    await page.goto('/profile');
    const github = page.getByRole('region', { name: 'GitHub', exact: true });
    const unlinks = github.getByRole('button', { name: /^Unlink @/ });
    await expect(unlinks).toHaveCount(2);
    const before = await github.getByRole('listitem').allTextContents();

    await github.getByRole('button', { name: 'Link another GitHub account' }).click();
    await expect(page.getByText(/^@.+ is already linked to you\.$/)).toBeVisible();
    await expect(github.getByRole('button', { name: /^Unlink @/ })).toHaveCount(2);
    expect(await github.getByRole('listitem').allTextContents()).toEqual(before);
  });
});
