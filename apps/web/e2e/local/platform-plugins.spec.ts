import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from '@playwright/test';
import { z } from 'zod';
import type { PluginSettingDto } from '@agentdesk/contracts';
import {
  API,
  asPlatformAdmin,
  inviteAndSignIn,
  listPlugins,
  newOrgUser,
  newPluginOrg,
  ok,
  openAddConnector,
  openConnections,
  platformAdminContext,
  restorePlatformPlugins,
  setOrgPlugin,
  setPlatformPlugin,
  type PluginOrg,
} from './helpers';

// BR-2 to BR-5 and BR-14 of the plugin management spec (the platform page and its API), on the real stack.
// Serial: it changes platform-wide settings, and puts them back in afterAll. Each case uses a fresh org with a random-suffix name.
// Also BR-1 of spec 2026-12-30-tier1-agent-plugins: the new agents in Add connector while their plugins are on (TC-1.1, TC-1.3).

test.describe.configure({ mode: 'serial' });

const CODEX = 'OpenAI Codex';
const PLATFORM_PLUGINS = '/platform/plugins';
const orgPluginsPath = (handle: string): string => `/o/${handle}/settings/plugins`;

const heading = (page: Page): Locator => page.getByRole('heading', { name: 'Plugins', level: 1 });
const section = (page: Page, name: string): Locator => page.getByRole('region', { name });
const rowOf = (page: Page, name: string): Locator =>
  page.getByRole('row').filter({ has: page.getByText(name, { exact: true }) });
const switchOf = (page: Page, name: string): Locator => page.getByRole('switch', { name: `Enable ${name}` });
const disableDialog = (page: Page, name: string): Locator => page.getByRole('dialog', { name: `Disable ${name}?` });

let pa: APIRequestContext;
let before: PluginSettingDto[];

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack (scripts/runner-stack.sh up)`).toBe(true);
  pa = await asPlatformAdmin();
  before = await listPlugins(pa, { type: 'platform' });
});

test.afterAll(async () => {
  try {
    await restorePlatformPlugins(pa, before);
  } finally {
    await pa.dispose();
  }
});

test.beforeEach(async () => {
  await setPlatformPlugin(pa, 'codex', true);
  await setPlatformPlugin(pa, 'gemini-cli', true);
  await setPlatformPlugin(pa, 'github-copilot-cli', true);
});

/** Opens the Add connector choices of the project and waits for them to load (Claude is always on). */
async function openAddConnectorChoices(org: PluginOrg): Promise<Locator> {
  await openConnections(org.page, org.handle, org.projectId);
  await openAddConnector(org.page);
  await expect(org.page.getByRole('radio', { name: 'Claude Code', exact: true })).toBeVisible();
  return org.page.getByRole('radio', { name: /Codex/ });
}

async function withOrg(browser: Browser, run: (org: PluginOrg) => Promise<void>): Promise<void> {
  const org = await newPluginOrg(browser, pa);
  try {
    await run(org);
  } finally {
    await org.close();
  }
}

async function openPlatformPage(browser: Browser): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await platformAdminContext(browser);
  const page = await context.newPage();
  await page.goto(PLATFORM_PLUGINS);
  await expect(heading(page)).toBeVisible();
  return { page, close: () => context.close() };
}

/** A project admin of a fresh org, on their open Add connector pane. */
async function asProjectAdminChoices(browser: Browser, run: (page: Page) => Promise<void>): Promise<void> {
  await withOrg(browser, async (org) => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await inviteAndSignIn(page, pa, org.orgId, `padmin-${org.handle}`, 'admin', {
        type: 'project',
        projectIds: [org.projectId],
      });
      await openConnections(page, org.handle, org.projectId);
      await openAddConnector(page);
      await expect(page.getByRole('radio', { name: 'Claude Code', exact: true })).toBeVisible();
      await run(page);
    } finally {
      await context.close();
    }
  });
}

test.describe('tier1 BR-1: the new agents as choices in Add connector', () => {
  const choiceOf = (page: Page, name: string): Locator => page.getByRole('radio', { name, exact: true });

  test('TC-1.1: with both plugins on, a project admin sees each new agent as a choice with its logo and name', async ({
    browser,
  }) => {
    await asProjectAdminChoices(browser, async (page) => {
      // The start of each agent's mark: a monogram or another vendor's mark does not match.
      for (const [name, mark] of [
        ['Gemini CLI', 'M16.793 10.358'],
        ['GitHub Copilot CLI', 'M19.245 5.364'],
      ] as const) {
        const card = page.locator('label').filter({ has: choiceOf(page, name) });
        await expect(card.getByText(name, { exact: true })).toBeVisible();
        await expect(card.locator(`svg path[d^="${mark}"]`)).toBeVisible();
      }
    });
  });

  test('TC-1.3: with the Gemini CLI plugin switched off on the platform, only GitHub Copilot CLI stays a choice', async ({
    browser,
  }) => {
    try {
      await setPlatformPlugin(pa, 'gemini-cli', false);
      await asProjectAdminChoices(browser, async (page) => {
        await expect(choiceOf(page, 'GitHub Copilot CLI')).toBeVisible();
        await expect(choiceOf(page, 'Gemini CLI')).toHaveCount(0);
      });
    } finally {
      await setPlatformPlugin(pa, 'gemini-cli', true);
    }
  });
});

test.describe('BR-2: platform plugins denied to non-platform-admins', () => {
  test('TC-2.1: an org admin who is not a platform admin opening /platform/plugins sees no access and no plugin', async ({
    browser,
  }) => {
    await withOrg(browser, async (org) => {
      await org.page.goto(PLATFORM_PLUGINS);

      await expect(org.page.getByRole('heading', { name: "You don't have access" })).toBeVisible();
      await expect(org.page.getByText('This area is for platform admins.', { exact: true })).toBeVisible();
      await expect(org.page.getByRole('link', { name: 'Go to projects' })).toBeVisible();
      await expect(org.page.getByRole('switch')).toHaveCount(0);
      await expect(org.page.getByText(CODEX, { exact: true })).toHaveCount(0);
    });
  });

  test('TC-2.2: an org member gets 403 on GET and PATCH of the platform plugins, naming no plugin, and has no menu entry', async ({
    browser,
  }) => {
    await withOrg(browser, async (org) => {
      const member = await newOrgUser(browser, pa, org.orgId, 'member');
      try {
        const read = await member.page.request.get('/api/platform/plugins');
        const write = await member.page.request.patch('/api/platform/plugins/claude', { data: { enabled: false } });
        expect(read.status()).toBe(403);
        expect(write.status()).toBe(403);
        for (const body of [await read.text(), await write.text()]) {
          expect(body).not.toMatch(/claude|codex|opencode/i);
        }

        await member.page.goto('/');
        await expect(member.page.getByRole('navigation', { name: 'Platform menu' })).toHaveCount(0);
        await expect(member.page.locator('a[href="/platform/plugins"]')).toHaveCount(0);
      } finally {
        await member.close();
      }
    });
  });

  test('TC-2.3: an org admin PATCH is refused with 403 and Claude still shows Enabled to the platform admin', async ({
    browser,
  }) => {
    await withOrg(browser, async (org) => {
      const res = await org.page.request.patch('/api/platform/plugins/claude', { data: { enabled: false } });
      expect(res.status()).toBe(403);
    });

    const platform = await openPlatformPage(browser);
    try {
      await expect(rowOf(platform.page, 'Claude Code')).toContainText('Enabled');
    } finally {
      await platform.close();
    }
  });
});

test.describe('BR-3: the platform list of plugins', () => {
  test('TC-3.2: one list holds Claude, Codex, OpenCode and every installed connector plugin with its kind chips', async ({
    browser,
  }) => {
    const platform = await openPlatformPage(browser);
    try {
      await expect(section(platform.page, 'Agents')).toHaveCount(0);
      await expect(section(platform.page, 'Connectors')).toHaveCount(0);
      for (const name of ['Claude Code', CODEX, 'OpenCode']) {
        await expect(rowOf(platform.page, name)).toContainText('agent');
      }
      const installed = await listPlugins(pa, { type: 'platform' });
      const others = installed.filter((p) => !p.kinds.includes('agent'));
      expect(others.length).toBeGreaterThan(0);
      for (const plugin of others) {
        for (const kind of plugin.kinds) await expect(rowOf(platform.page, plugin.displayName)).toContainText(kind);
      }
      await expect(platform.page.getByText('connector', { exact: true })).toHaveCount(0);
    } finally {
      await platform.close();
    }
  });

  test('TC-3.5: the kind chips filter the list by one or more kinds', async ({ browser }) => {
    const platform = await openPlatformPage(browser);
    try {
      await platform.page.getByRole('button', { name: 'agent', pressed: false, exact: true }).click();
      await expect(rowOf(platform.page, 'Claude Code')).toBeVisible();
      const boardKind = platform.page.getByText('board', { exact: true });
      await expect(platform.page.getByRole('row').filter({ has: boardKind })).toHaveCount(0);
      await platform.page.getByRole('button', { name: 'board', pressed: false, exact: true }).click();
      await expect(rowOf(platform.page, 'Claude Code')).toBeVisible();
      await expect(platform.page.getByRole('row').filter({ has: boardKind }).first()).toBeVisible();
    } finally {
      await platform.close();
    }
  });

  test('TC-3.3: no login-only plugin is listed', async ({ browser }) => {
    const platform = await openPlatformPage(browser);
    try {
      const loginPlugins = z
        .array(z.object({ id: z.string(), displayName: z.string() }))
        .parse(await ok(await pa.get('/api/platform/login-plugins'), 200, 'login plugins'));
      const installedIds = new Set((await listPlugins(pa, { type: 'platform' })).map((p) => p.id));
      const loginOnly = loginPlugins.filter((p) => !installedIds.has(p.id));
      expect(loginOnly.length).toBeGreaterThan(0);
      for (const name of ['Google', 'Keycloak', 'OIDC', ...loginOnly.map((p) => p.displayName)]) {
        if (name === 'GitHub') continue; // a connector of the same name may be installed; the API check above covers ids
        await expect(platform.page.getByRole('row').filter({ hasText: new RegExp(`^${name}\\b`) })).toHaveCount(0);
      }
    } finally {
      await platform.close();
    }
  });
});

test.describe('BR-4: platform disable', () => {
  test('TC-4.1: disabling Codex asks first, and the row shows Disabled after a reload', async ({ browser }) => {
    const platform = await openPlatformPage(browser);
    try {
      await expect(rowOf(platform.page, CODEX)).toContainText('Enabled');

      await switchOf(platform.page, CODEX).click();
      const dialog = disableDialog(platform.page, CODEX);
      await expect(dialog).toContainText('Turning a plugin off makes it unavailable to every organization.');
      await dialog.getByRole('button', { name: 'Disable', exact: true }).click();
      await expect(rowOf(platform.page, CODEX)).toContainText('Disabled');

      await platform.page.reload();
      await expect(heading(platform.page)).toBeVisible();
      await expect(rowOf(platform.page, CODEX)).toContainText('Disabled');
    } finally {
      await platform.close();
    }
  });

  test('TC-4.2: with Codex disabled at the platform, the org Plugins page and the add-agent choices leave it out', async ({
    browser,
  }) => {
    await withOrg(browser, async (org) => {
      await org.page.goto(orgPluginsPath(org.handle));
      await expect(heading(org.page)).toBeVisible();
      await expect(rowOf(org.page, CODEX)).toBeVisible();

      await setPlatformPlugin(pa, 'codex', false);

      await org.page.reload();
      await expect(heading(org.page)).toBeVisible();
      await expect(rowOf(org.page, 'Claude Code')).toBeVisible();
      await expect(org.page.getByText(CODEX, { exact: true })).toHaveCount(0);
      const codexChoice = await openAddConnectorChoices(org);
      await expect(codexChoice).toHaveCount(0);
    });
  });

  test('TC-4.3: pressing Cancel in the disable dialog keeps Codex Enabled, before and after a reload', async ({
    browser,
  }) => {
    const platform = await openPlatformPage(browser);
    try {
      await switchOf(platform.page, CODEX).click();
      const dialog = disableDialog(platform.page, CODEX);
      await expect(dialog).toBeVisible();
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(dialog).toHaveCount(0);
      await expect(rowOf(platform.page, CODEX)).toContainText('Enabled');

      await platform.page.reload();
      await expect(heading(platform.page)).toBeVisible();
      await expect(rowOf(platform.page, CODEX)).toContainText('Enabled');
    } finally {
      await platform.close();
    }
  });
});

test.describe('BR-5: platform enable', () => {
  test('TC-5.1: enabling Codex needs no dialog, shows Enabled after a reload and returns it to the org list', async ({
    browser,
  }) => {
    await withOrg(browser, async (org) => {
      await setPlatformPlugin(pa, 'codex', false);
      const platform = await openPlatformPage(browser);
      try {
        await expect(rowOf(platform.page, CODEX)).toContainText('Disabled');

        await switchOf(platform.page, CODEX).click();
        await expect(rowOf(platform.page, CODEX)).toContainText('Enabled');
        await expect(platform.page.getByRole('dialog')).toHaveCount(0);

        await platform.page.reload();
        await expect(heading(platform.page)).toBeVisible();
        await expect(rowOf(platform.page, CODEX)).toContainText('Enabled');
      } finally {
        await platform.close();
      }

      await org.page.goto(orgPluginsPath(org.handle));
      await expect(heading(org.page)).toBeVisible();
      await expect(rowOf(org.page, CODEX)).toBeVisible();
    });
  });

  test("TC-5.2: an org's own earlier disable of Codex still holds after the platform disabled and re-enabled it", async ({
    browser,
  }) => {
    await withOrg(browser, async (org) => {
      await setOrgPlugin(org.page.request, org.orgId, 'codex', false);
      await setPlatformPlugin(pa, 'codex', false);
      await setPlatformPlugin(pa, 'codex', true);

      await org.page.goto(orgPluginsPath(org.handle));
      await expect(heading(org.page)).toBeVisible();
      await expect(rowOf(org.page, CODEX)).toContainText('Disabled');
    });
  });
});

test.describe('BR-14: enabling a plugin the platform disabled', () => {
  test('BR-14: a direct org enable of a platform-disabled plugin answers 404 and changes nothing', async ({
    browser,
  }) => {
    await withOrg(browser, async (org) => {
      await setPlatformPlugin(pa, 'codex', false);

      const res = await org.page.request.patch(`/api/orgs/${org.orgId}/plugins/codex`, { data: { enabled: true } });
      expect(res.status()).toBe(404);

      const rows = await listPlugins(org.page.request, { type: 'org', orgId: org.orgId });
      expect(rows.map((p) => p.id)).not.toContain('codex');
    });
  });
});
