import { createRequire } from 'node:module';
import { expect, test, type Page } from '@playwright/test';
import { holdReads, release, seedLoginMethods, setRead, startSignedOut } from './mock';

/*
 * The sign-in page's methods on the mocked API (ADR-0103): one button per enabled login method, the empty, loading and
 * error states, and the redesigned look. `GET /api/auth-methods` answers from the login methods scenario
 * (`seedLoginMethods`; src/mocks/msw/loginMethods.ts): `several` is GitHub, Acme SSO and Company GitLab enabled with
 * Google Workspace disabled, `one` is GitHub alone, `none` is rows that are all disabled. The failure messages after a provider round trip
 * (BR-17) are the existing banners, kept in onboarding.spec.ts (mock) and the local specs (real issuer).
 */
test.describe.configure({ timeout: 60_000 });

/** The sign-in buttons of the page, by accessible name. */
const signInButtons = (page: Page) => page.getByRole('button', { name: /^Sign in with / });

async function openSignIn(page: Page, scenario: Parameters<typeof seedLoginMethods>[1]): Promise<void> {
  await startSignedOut(page);
  await seedLoginMethods(page, scenario);
  await page.goto('/sign-in');
}

test.describe('BR-14: one button per enabled method', () => {
  test('TC-14.1: the page shows a button per enabled method and none for a disabled one', async ({ page }) => {
    await openSignIn(page, 'several');
    await expect(page.getByRole('heading', { name: 'Sign in to Agent Desk', level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in with GitHub', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in with Acme SSO', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in with Company GitLab', exact: true })).toBeVisible();
    await expect(signInButtons(page)).toHaveCount(3);
    await expect(page.getByRole('button', { name: /Google Workspace/ })).toHaveCount(0);
  });

  test('TC-14.2: with one enabled method the page shows exactly one button', async ({ page }) => {
    await openSignIn(page, 'one');
    await expect(page.getByRole('button', { name: 'Sign in with GitHub', exact: true })).toBeVisible();
    await expect(signInButtons(page)).toHaveCount(1);
  });
});

test.describe('BR-15: methods exist, none is enabled', () => {
  test('TC-15.1: the page says no method is set up, with no buttons and no setup entry', async ({ page }) => {
    await openSignIn(page, 'none');
    await expect(page.getByText('No sign-in method is set up. Ask a platform admin.')).toBeVisible();
    await expect(signInButtons(page)).toHaveCount(0);
    await expect(page.getByLabel('Setup code')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Set up how people sign in' })).toHaveCount(0);
  });
});

test.describe('BR-18: loading and error on the login page', () => {
  test('TC-18.1: a loading state shows until the methods arrive, then the buttons', async ({ page }) => {
    await startSignedOut(page);
    await seedLoginMethods(page, 'several');
    await holdReads(page, { signInMethods: 'hold' });
    await page.goto('/sign-in');
    await expect(page.getByRole('status', { name: 'Loading sign-in methods' })).toBeVisible();
    await expect(signInButtons(page)).toHaveCount(0);
    await release(page, 'signInMethods');
    await expect(page.getByRole('button', { name: 'Sign in with GitHub', exact: true })).toBeVisible();
    await expect(page.getByRole('status', { name: 'Loading sign-in methods' })).toHaveCount(0);
  });

  test('TC-18.2: a failed load shows an error with Retry, and Retry shows the buttons', async ({ page }) => {
    await startSignedOut(page);
    await seedLoginMethods(page, 'several');
    await holdReads(page, { signInMethods: 'fail' });
    await page.goto('/sign-in');
    // The query retries a failed read a few times before it reports the error.
    await expect(page.getByText('Could not load sign-in methods')).toBeVisible({ timeout: 20_000 });
    await expect(signInButtons(page)).toHaveCount(0);
    // The scenario now succeeds: the read is answered by the mock API again.
    await setRead(page, 'signInMethods');
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByRole('button', { name: 'Sign in with GitHub', exact: true })).toBeVisible();
    await expect(page.getByText('Could not load sign-in methods')).toHaveCount(0);
  });
});

test.describe('BR-25: the redesigned look', () => {
  test.use({ viewport: { width: 1280, height: 800 } });

  test('TC-25.1: one centered column with the brand, heading, lead, stacked full-width buttons and the privacy line', async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: 'light' });
    await openSignIn(page, 'several');
    const main = page.getByRole('main');
    await expect(main.getByRole('heading', { name: 'Sign in to Agent Desk', level: 1 })).toBeVisible();
    await expect(
      main.getByText('Hand tickets to Claude Code, and watch every run live in its own container.'),
    ).toBeVisible();
    await expect(
      main.getByText('We read your name and email from the account you choose. Nothing else.'),
    ).toBeVisible();
    await expect(main.getByRole('img', { name: 'Agent Desk' })).toBeVisible();
    await expect(page.getByRole('navigation')).toHaveCount(0);
    await expect(page.getByRole('complementary')).toHaveCount(0);
    await expect(page.getByText('Proof of concept.')).toHaveCount(0);
    // One column and nothing beside it: the page holds a single block, so there is no sample pane.
    const column = main.locator(':scope > div');
    await expect(column).toHaveCount(1);

    const buttons = signInButtons(page);
    await expect(buttons).toHaveCount(3);
    const columnBox = await column.boundingBox();
    const boxes = await Promise.all([0, 1, 2].map((i) => buttons.nth(i).boundingBox()));
    if (columnBox === null || boxes.some((b) => b === null)) throw new Error('The column or buttons have no box.');
    const [first, second, third] = boxes;
    if (first === null || second === null || third === null) throw new Error('The buttons have no box.');
    // Stacked: each sits under the one before, and each fills the width of the column.
    expect(second.y).toBeGreaterThan(first.y + first.height - 1);
    expect(third.y).toBeGreaterThan(second.y + second.height - 1);
    for (const box of [first, second, third]) {
      expect(Math.abs(box.width - columnBox.width)).toBeLessThan(1);
      expect(Math.abs(box.x - columnBox.x)).toBeLessThan(1);
    }
    // The column is centered on the page.
    const viewport = page.viewportSize();
    if (viewport === null) throw new Error('No viewport.');
    expect(Math.abs(columnBox.x + columnBox.width / 2 - viewport.width / 2)).toBeLessThan(4);
  });

  async function expectNoAxeViolation(page: Page): Promise<void> {
    await page.addScriptTag({ path: createRequire(import.meta.url).resolve('axe-core/axe.min.js') });
    const violations = await page.evaluate(async () => {
      interface Axe {
        run(ctx: Document): Promise<{ violations: Array<{ id: string }> }>;
      }
      const axe = (window as unknown as { axe: Axe }).axe;
      return (await axe.run(document)).violations.map((v) => v.id);
    });
    expect(violations).toEqual([]);
  }

  test('TC-25.2: the page is readable in the dark scheme and axe reports no violation', async ({ page }) => {
    await page.emulateMedia({ colorScheme: 'dark' });
    await openSignIn(page, 'several');
    await expect(page.getByRole('button', { name: 'Sign in with GitHub', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Sign in to Agent Desk', level: 1 })).toBeVisible();
    await expectNoAxeViolation(page);
  });

  test('TC-25.3: at phone width nothing scrolls sideways and the buttons stack, fully visible', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openSignIn(page, 'several');
    const buttons = signInButtons(page);
    await expect(buttons).toHaveCount(3);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow).toBeLessThanOrEqual(0);
    const first = await buttons.nth(0).boundingBox();
    const second = await buttons.nth(1).boundingBox();
    if (first === null || second === null) throw new Error('The buttons have no box.');
    expect(second.y).toBeGreaterThan(first.y + first.height - 1);
    for (const box of [first, second]) {
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
  });
});

test.describe('BR-26: the real provider logos', () => {
  test('TC-26.1: each sign-in button shows its provider brand svg', async ({ page }) => {
    await openSignIn(page, 'several');
    // The `several` scenario enables github, oidc and gitlab; google is disabled and keycloak has no row.
    for (const name of ['Sign in with GitHub', 'Sign in with Acme SSO', 'Sign in with Company GitLab']) {
      const svg = page.getByRole('button', { name, exact: true }).locator('svg');
      await expect(svg).toHaveCount(1);
      await expect(svg).toBeVisible();
      await expect(svg.locator('path').first()).toHaveAttribute('d', /\S/);
    }
  });
});
