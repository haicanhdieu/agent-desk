import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  PLUGINS_PATCH_FAILS_REQUEST_ID,
  PLUGINS_SCENARIO_KEY,
  type PluginsScenario,
} from '../../src/mocks/msw/plugins';
import type { PlatformScenario } from '../../src/mocks/msw/platformScenarios';
import { ORG, answerJson, seedPlatform } from './mock';

const row = (id: string, kind: 'agent' | 'connector', displayName: string, enabled: boolean) => ({
  id,
  kind,
  displayName,
  logo: id,
  enabled,
  explicit: true,
});
/** The list with Codex Enabled (the default seed has it off). */
const CODEX_ON = [row('claude', 'agent', 'Claude', true), row('codex', 'agent', 'Codex', true)];

/*
 * The platform Plugins page on the mocked API (spec plugin-management: TC-1.1, TC-1.2, TC-3.1, TC-3.4, TC-25.1,
 * TC-25.2, TC-25.4, TC-25.6). The plugins scenario (src/mocks/msw/plugins.ts) is seeded before the first goto:
 * the default holds Claude, OpenCode, GitHub and Jira on and Codex and GitLab off; `empty` lists nothing,
 * `patch-fails` fails every write with a request id, `patch-slow` holds a write back.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const PAGE_PATH = '/platform/plugins';

async function seedPlugins(page: Page, scenario: PluginsScenario): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      sessionStorage.setItem(key, value);
    },
    [PLUGINS_SCENARIO_KEY, scenario] as const,
  );
}

async function open(
  page: Page,
  opts: { plugins?: PluginsScenario; platform?: PlatformScenario; path?: string } = {},
): Promise<void> {
  await seedPlatform(page, opts.platform ?? 'platformAdminOrgs');
  if (opts.plugins) await seedPlugins(page, opts.plugins);
  await page.goto(opts.path ?? PAGE_PATH);
}

const heading = (page: Page): Locator => page.getByRole('heading', { name: 'Plugins', level: 1 });
const section = (page: Page, name: string): Locator => page.getByRole('region', { name });
const rowOf = (page: Page, name: string): Locator =>
  page.getByRole('row').filter({ has: page.getByText(name, { exact: true }) });
const switchOf = (page: Page, name: string): Locator => page.getByRole('switch', { name: `Enable ${name}` });

test.describe('BR-1: the Plugins entry in Platform admin', () => {
  test('TC-1.1: the menu lists "Plugins" after "Login methods" and it opens the page', async ({ page }) => {
    await open(page, { path: '/platform/orgs' });
    const side = page.getByRole('navigation', { name: 'Platform menu' });
    await expect(side).toBeVisible();

    const labels = (await side.getByRole('link').allTextContents()).map((n) => n.trim());
    expect(labels.indexOf('Plugins')).toBe(labels.indexOf('Login methods') + 1);

    await side.getByRole('link', { name: 'Plugins', exact: true }).click();

    await expect(page).toHaveURL(/\/platform\/plugins$/);
    await expect(heading(page)).toBeVisible();
  });

  test('TC-1.2: an org owner who is not a platform admin sees no platform "Plugins" entry', async ({ page }) => {
    await open(page, { platform: 'ownerNoPlatform', path: `/o/${ORG}/projects` });
    await expect(page.getByText('invoicer-api', { exact: true }).first()).toBeVisible();

    await expect(page.getByRole('navigation', { name: 'Platform menu' })).toHaveCount(0);
    await expect(page.locator('a[href="/platform/plugins"]')).toHaveCount(0);
  });
});

test.describe('BR-3: the plugin list', () => {
  test('TC-3.1: Agents and Connectors sections with Name, Type and Status, a status and a switch on every row', async ({
    page,
  }) => {
    await open(page);
    await expect(heading(page)).toBeVisible();

    const agents = section(page, 'Agents');
    const connectors = section(page, 'Connectors');
    await expect(agents.getByRole('heading', { name: 'Agents', level: 2 })).toBeVisible();
    await expect(connectors.getByRole('heading', { name: 'Connectors', level: 2 })).toBeVisible();
    for (const group of [agents, connectors]) {
      await expect(group.getByRole('columnheader')).toHaveText(['Name', 'Type', 'Status', 'Enable']);
    }

    await expect(agents.getByRole('row')).toHaveCount(4);
    await expect(connectors.getByRole('row')).toHaveCount(4);
    for (const name of ['Claude', 'Codex', 'OpenCode']) {
      await expect(rowOf(page, name).getByRole('cell').nth(1)).toHaveText('Agent');
    }
    for (const name of ['GitHub', 'GitLab', 'Jira']) {
      await expect(rowOf(page, name).getByRole('cell').nth(1)).toHaveText('Connector');
    }
    await expect(rowOf(page, 'Claude')).toContainText('Enabled');
    await expect(rowOf(page, 'Codex')).toContainText('Disabled');
    await expect(rowOf(page, 'GitLab')).toContainText('Disabled');
    for (const name of ['Claude', 'Codex', 'OpenCode', 'GitHub', 'GitLab', 'Jira']) {
      await expect(switchOf(page, name)).toBeVisible();
    }
  });

  test('TC-3.4: with no plugin the page shows "No plugins installed" instead of the tables', async ({ page }) => {
    await open(page, { plugins: 'empty' });
    await expect(heading(page)).toBeVisible();

    await expect(page.getByRole('heading', { name: 'No plugins installed' })).toBeVisible();
    await expect(page.getByRole('table')).toHaveCount(0);
  });
});

test.describe('BR-25: loading, load failure and failed toggles', () => {
  test('TC-25.1: while the list is delayed the page shows a loading state, then the list', async ({ page }) => {
    // The first read of the list is held back by the page's own fetch hook; the skeleton shows until it answers.
    await page.addInitScript(() => {
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
        if (url.pathname === '/api/platform/plugins' && (init?.method ?? 'GET').toUpperCase() === 'GET') {
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
        return original(input, init);
      };
    });
    await open(page);

    await expect(page.getByRole('status', { name: 'Loading' })).toBeVisible();
    await expect(heading(page)).toHaveCount(0);

    await expect(heading(page)).toBeVisible();
    await expect(page.getByRole('status', { name: 'Loading' })).toHaveCount(0);
    await expect(section(page, 'Agents')).toBeVisible();
  });

  test('TC-25.2: a failed read shows an error with Retry, and Retry loads the list', async ({ page }) => {
    // The list answers 500 (the query's own automatic retries included) until the spec flips the flag just before Retry.
    await page.addInitScript(() => {
      const original = window.fetch.bind(window);
      const flags = window as unknown as { pluginsHealthy?: boolean };
      window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
        const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
        if (!flags.pluginsHealthy && method === 'GET' && url.pathname === '/api/platform/plugins') {
          return new Response(JSON.stringify({ status: 500, title: 'Internal server error', type: 'internal' }), {
            status: 500,
            headers: { 'content-type': 'application/problem+json' },
          });
        }
        return original(input, init);
      };
    });
    await open(page);

    const retry = page.getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible();
    await expect(page.getByRole('table')).toHaveCount(0);

    await page.evaluate(() => {
      (window as unknown as { pluginsHealthy?: boolean }).pluginsHealthy = true;
    });
    await retry.click();

    await expect(heading(page)).toBeVisible();
    await expect(section(page, 'Agents')).toBeVisible();
  });

  test('TC-25.4: a failed disable shows "Could not disable Codex" with a request id and Codex stays Enabled', async ({
    page,
  }) => {
    await answerJson(page, [{ path: '^/api/platform/plugins$', body: CODEX_ON }]);
    await open(page, { plugins: 'patch-fails' });
    await expect(heading(page)).toBeVisible();
    await expect(rowOf(page, 'Codex')).toContainText('Enabled');

    await switchOf(page, 'Codex').click();
    await page
      .getByRole('dialog', { name: 'Disable Codex?' })
      .getByRole('button', { name: 'Disable', exact: true })
      .click();

    const banner = page.getByRole('alert').filter({ hasText: 'Could not disable Codex' });
    await expect(banner).toBeVisible();
    await expect(banner).toContainText(`Request ID: ${PLUGINS_PATCH_FAILS_REQUEST_ID}`);
    await expect(rowOf(page, 'Codex')).toContainText('Enabled');
    await expect(switchOf(page, 'Codex')).toBeChecked();
  });

  test('TC-25.6: while an enable is in flight the row says "Working…" with its switch disabled, then Enabled', async ({
    page,
  }) => {
    await open(page, { plugins: 'patch-slow' });
    await expect(rowOf(page, 'Codex')).toContainText('Disabled');

    await switchOf(page, 'Codex').click();

    await expect(rowOf(page, 'Codex').getByText('Working…')).toBeVisible();
    await expect(switchOf(page, 'Codex')).toBeDisabled();

    await expect(rowOf(page, 'Codex').getByText('Working…')).toHaveCount(0);
    await expect(rowOf(page, 'Codex')).toContainText('Enabled');
    await expect(switchOf(page, 'Codex')).toBeEnabled();
  });
});
