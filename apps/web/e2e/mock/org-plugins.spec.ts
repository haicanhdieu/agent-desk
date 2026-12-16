import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  PLUGINS_PATCH_FAILS_REQUEST_ID,
  PLUGINS_SCENARIO_KEY,
  type PluginsScenario,
} from '../../src/mocks/msw/plugins';
import type { TenantAdminScenario } from '../../src/mocks/msw/tenantAdminScenarios';
import { ORG, seedTenantAdmin } from './mock';

/*
 * The organization Plugins page on the mocked API (spec plugin-management: TC-9.1 to TC-9.3, TC-10.1, TC-10.3,
 * TC-10.4, TC-25.3, TC-25.5). The role is a tenant admin scenario (mock.ts `seedTenantAdmin`); the plugins scenario
 * (src/mocks/msw/plugins.ts) is seeded before the first goto. The default has Claude, OpenCode, GitHub and Jira on at the
 * platform, with OpenCode and Jira switched off by this org; Codex and GitLab are off at the platform and not listed.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const PROJECTS = `/o/${ORG}/projects`;
const PLUGINS = `/o/${ORG}/settings/plugins`;

async function open(
  page: Page,
  role: TenantAdminScenario,
  path: string,
  plugins: PluginsScenario = 'mixed',
): Promise<void> {
  await seedTenantAdmin(page, role);
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [PLUGINS_SCENARIO_KEY, plugins] as const,
  );
  await page.goto(path);
}

const orgMenu = (page: Page): Locator => page.getByRole('navigation', { name: 'Organization menu' });
const heading = (page: Page): Locator => page.getByRole('heading', { name: 'Plugins', level: 1 });
const rowOf = (page: Page, name: string): Locator =>
  page.getByRole('row').filter({ has: page.getByText(name, { exact: true }) });
const switchOf = (page: Page, name: string): Locator => page.getByRole('switch', { name: `Enable ${name}` });

test.describe('BR-9: the Plugins entry in Organization settings', () => {
  test('TC-9.1: an org owner sees "Plugins" as the last Settings item and it opens the page', async ({ page }) => {
    await open(page, 'soleOwner', PROJECTS);
    await expect(orgMenu(page)).toBeVisible();

    const labels = (await orgMenu(page).getByRole('link').allTextContents()).map((n) => n.trim());
    expect(labels.at(-1)).toBe('Plugins');

    await orgMenu(page).getByRole('link', { name: 'Plugins', exact: true }).click();

    await expect(page).toHaveURL(new RegExp(`/o/${ORG}/settings/plugins$`));
    await expect(heading(page)).toBeVisible();
  });

  test('TC-9.2: an org admin sees the "Plugins" entry and it opens the page', async ({ page }) => {
    await open(page, 'admin', PROJECTS);
    const entry = orgMenu(page).getByRole('link', { name: 'Plugins', exact: true });
    await expect(entry).toBeVisible();

    await entry.click();

    await expect(page).toHaveURL(new RegExp(`/o/${ORG}/settings/plugins$`));
    await expect(heading(page)).toBeVisible();
  });

  for (const role of ['member', 'viewer'] as const) {
    test(`TC-9.3: a ${role} sees no "Plugins" entry and the direct URL shows no access (${role})`, async ({ page }) => {
      await open(page, role, PROJECTS);
      await expect(page.getByRole('heading', { name: 'Projects', level: 1 })).toBeVisible();
      await expect(orgMenu(page).getByRole('link', { name: 'Plugins' })).toHaveCount(0);

      await page.goto(PLUGINS);

      await expect(page.getByRole('heading', { name: "You don't have access" })).toBeVisible();
      await expect(page.getByText('This page is for organization admins.', { exact: true })).toBeVisible();
      await expect(page.getByRole('link', { name: 'Go to projects' })).toBeVisible();
      await expect(orgMenu(page).getByRole('link', { name: 'Plugins' })).toHaveCount(0);
      await expect(page.getByRole('table')).toHaveCount(0);
    });
  }

  // The settings layout no longer draws the no-access state itself: the other pages keep the generic one.
  for (const role of ['member', 'viewer'] as const) {
    for (const path of [`/o/${ORG}/settings`, `/o/${ORG}/settings/members`]) {
      test(`TC-9.3: a ${role} opening ${path} still sees the generic no access`, async ({ page }) => {
        await open(page, role, path);

        await expect(page.getByRole('heading', { name: "You don't have access" })).toBeVisible();
        await expect(page.getByText('Ask an owner of this organization to give you access.')).toBeVisible();
        await expect(page.getByText('This page is for organization admins.', { exact: true })).toHaveCount(0);
      });
    }
  }
});

test.describe('BR-10: the organization plugin list', () => {
  test('TC-10.1: the notes and one list with the org status, and no platform-disabled plugin', async ({ page }) => {
    await open(page, 'admin', PLUGINS);
    await expect(heading(page)).toBeVisible();

    await expect(page.getByText('Only plugins enabled by the platform are listed.', { exact: true })).toBeVisible();
    await expect(
      page.getByText('Turning a plugin off makes it unavailable to every project in this organization.', {
        exact: true,
      }),
    ).toBeVisible();
    await expect(page.getByRole('region', { name: 'Agents' })).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Connectors' })).toHaveCount(0);
    await expect(page.getByRole('table')).toHaveCount(1);

    await expect(rowOf(page, 'Claude')).toContainText('Enabled');
    await expect(rowOf(page, 'OpenCode')).toContainText('Disabled');
    await expect(rowOf(page, 'GitHub')).toContainText('Enabled');
    await expect(rowOf(page, 'Jira')).toContainText('Disabled');
    // Codex and GitLab are off at the platform: absent, not greyed out.
    await expect(page.getByText('Codex', { exact: true })).toHaveCount(0);
    await expect(page.getByText('GitLab', { exact: true })).toHaveCount(0);
  });

  test('TC-10.4: a kind chip narrows the list and a second chip adds its kind', async ({ page }) => {
    await open(page, 'admin', PLUGINS);
    await expect(page.getByRole('table').getByRole('row')).toHaveCount(5);

    await page.getByRole('button', { name: 'repo', pressed: false, exact: true }).click();
    // The header row and GitHub.
    await expect(page.getByRole('table').getByRole('row')).toHaveCount(2);
    await expect(rowOf(page, 'GitHub')).toBeVisible();
    await expect(rowOf(page, 'Claude')).toHaveCount(0);

    await page.getByRole('button', { name: 'agent', pressed: false, exact: true }).click();
    // The union: GitHub, Claude and OpenCode, still without Jira.
    await expect(page.getByRole('table').getByRole('row')).toHaveCount(4);
    await expect(rowOf(page, 'Claude')).toBeVisible();
    await expect(rowOf(page, 'OpenCode')).toBeVisible();
    await expect(rowOf(page, 'Jira')).toHaveCount(0);
  });

  test('TC-10.3: with no plugin enabled at the platform the page says so', async ({ page }) => {
    await open(page, 'admin', PLUGINS, 'empty');
    await expect(heading(page)).toBeVisible();

    await expect(page.getByRole('heading', { name: 'No plugins are enabled for this platform yet' })).toBeVisible();
    await expect(page.getByRole('table')).toHaveCount(0);
  });
});

test.describe('BR-25: load failure and failed toggles', () => {
  test('TC-25.3: a failed list read shows an error with Retry', async ({ page }) => {
    await open(page, 'admin', PLUGINS, 'error');

    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(page.getByRole('table')).toHaveCount(0);
  });

  test('TC-25.5: a failed enable shows "Could not enable OpenCode" with a request id and the row stays Disabled', async ({
    page,
  }) => {
    await open(page, 'admin', PLUGINS, 'patch-fails');
    await expect(rowOf(page, 'OpenCode')).toContainText('Disabled');

    await switchOf(page, 'OpenCode').click();

    const banner = page.getByRole('alert').filter({ hasText: 'Could not enable OpenCode' });
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(`Request ID: ${PLUGINS_PATCH_FAILS_REQUEST_ID}`);
    await expect(rowOf(page, 'OpenCode')).toContainText('Disabled');
    await expect(switchOf(page, 'OpenCode')).not.toBeChecked();
  });
});
