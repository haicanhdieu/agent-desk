import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from '@playwright/test';
import type { PluginSettingDto } from '@agentdesk/contracts';
import {
  API,
  asPlatformAdmin,
  connectFake,
  connectorsList,
  listPlugins,
  newOrgUser,
  newPluginOrg,
  openAddConnector,
  openConnections,
  restorePlatformPlugins,
  setOrgPlugin,
  setPlatformPlugin,
  type PluginOrg,
} from './helpers';

// BR-9 to BR-13, BR-19 and BR-26 of the plugin management spec (the org Plugins page and what it does to the add-agent choices), on the real stack.
// Serial: it changes platform-wide settings, and puts them back in afterAll. Each case uses a fresh org with a random-suffix name.

test.describe.configure({ mode: 'serial' });

const CODEX = 'OpenAI Codex';
const orgPluginsPath = (handle: string): string => `/o/${handle}/settings/plugins`;

const heading = (page: Page): Locator => page.getByRole('heading', { name: 'Plugins', level: 1 });
const rowOf = (page: Page, name: string): Locator =>
  page.getByRole('row').filter({ has: page.getByText(name, { exact: true }) });
const switchOf = (page: Page, name: string): Locator => page.getByRole('switch', { name: `Enable ${name}` });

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
});

async function withOrg(browser: Browser, run: (org: PluginOrg) => Promise<void>): Promise<void> {
  const org = await newPluginOrg(browser, pa);
  try {
    await run(org);
  } finally {
    await org.close();
  }
}

async function openOrgPlugins(org: PluginOrg): Promise<void> {
  await org.page.goto(orgPluginsPath(org.handle));
  await expect(heading(org.page)).toBeVisible();
}

/** Opens the Add connector choices of the org's project and waits for them to load (Claude is always on). */
async function addAgentCodexChoice(org: PluginOrg): Promise<Locator> {
  await openConnections(org.page, org.handle, org.projectId);
  const choices = await openAddConnector(org.page);
  await expect(choices.getByRole('radio', { name: 'Claude Code', exact: true })).toBeVisible();
  return choices.getByRole('radio', { name: /Codex/ });
}

async function disableCodexInUi(org: PluginOrg): Promise<void> {
  await switchOf(org.page, CODEX).click();
  const dialog = org.page.getByRole('dialog', { name: `Disable ${CODEX}?` });
  await expect(dialog).toContainText(
    'Turning a plugin off makes it unavailable to every project in this organization.',
  );
  await dialog.getByRole('button', { name: 'Disable', exact: true }).click();
  await expect(rowOf(org.page, CODEX)).toContainText('Disabled');
}

test.describe('BR-9: org plugins need the org admin permission', () => {
  for (const roleKey of ['member', 'viewer'] as const) {
    test(`TC-9.4: an org ${roleKey} gets 403 on GET and PATCH of the org plugins and no plugin data`, async ({
      browser,
    }) => {
      await withOrg(browser, async (org) => {
        const user = await newOrgUser(browser, pa, org.orgId, roleKey);
        try {
          const read = await user.page.request.get(`/api/orgs/${org.orgId}/plugins`);
          const write = await user.page.request.patch(`/api/orgs/${org.orgId}/plugins/claude`, {
            data: { enabled: false },
          });
          expect(read.status()).toBe(403);
          expect(write.status()).toBe(403);
          for (const body of [await read.text(), await write.text()]) {
            expect(body).not.toMatch(/claude|codex|opencode/i);
          }
        } finally {
          await user.close();
        }
      });
    });
  }
});

test.describe('BR-10: platform-disabled plugins are not listed', () => {
  test('TC-10.2: with Codex disabled at the platform the org list omits it and keeps the enabled plugins', async ({
    browser,
  }) => {
    await withOrg(browser, async (org) => {
      await setPlatformPlugin(pa, 'codex', false);
      const platform = await listPlugins(pa, { type: 'platform' });
      const enabled = platform.filter((p) => p.enabled);
      expect(enabled.length, 'the platform still has enabled plugins').toBeGreaterThan(0);
      expect(
        enabled.map((p) => p.displayName),
        'Codex is the plugin that is off',
      ).not.toContain(CODEX);

      await openOrgPlugins(org);

      for (const plugin of enabled) {
        await expect(rowOf(org.page, plugin.displayName), `${plugin.displayName} is listed`).toBeVisible();
      }
      await expect(org.page.getByText(CODEX, { exact: true })).toHaveCount(0);
    });
  });
});

test.describe('BR-11: a fresh org inherits the platform defaults', () => {
  test('TC-11.1: every listed plugin shows Enabled, default and the add-agent choices include the enabled agents', async ({
    browser,
  }) => {
    await withOrg(browser, async (org) => {
      await openOrgPlugins(org);
      const rows = org.page.getByRole('row').filter({ has: org.page.getByRole('switch') });
      const count = await rows.count();
      expect(count).toBeGreaterThan(0);
      for (let i = 0; i < count; i += 1) {
        await expect(rows.nth(i)).toContainText('Enabled, default');
      }

      const codexChoice = await addAgentCodexChoice(org);
      await expect(codexChoice).toBeVisible();
    });
  });
});

test.describe('BR-12: an org disable stays inside the org', () => {
  test('TC-12.1: org A disables Codex through the dialog; the row shows Disabled after a reload and the choices drop it', async ({
    browser,
  }) => {
    await withOrg(browser, async (orgA) => {
      await openOrgPlugins(orgA);
      await disableCodexInUi(orgA);

      await orgA.page.reload();
      await expect(heading(orgA.page)).toBeVisible();
      await expect(rowOf(orgA.page, CODEX)).toContainText('Disabled');

      await expect(await addAgentCodexChoice(orgA)).toHaveCount(0);
    });
  });

  test('TC-12.2: org B still shows Codex Enabled and offers it after org A disabled it', async ({ browser }) => {
    await withOrg(browser, async (orgA) => {
      await withOrg(browser, async (orgB) => {
        await setOrgPlugin(orgA.page.request, orgA.orgId, 'codex', false);

        await openOrgPlugins(orgB);
        await expect(rowOf(orgB.page, CODEX)).toContainText('Enabled');
        await expect(await addAgentCodexChoice(orgB)).toBeVisible();
      });
    });
  });
});

test.describe('BR-13: an org enable', () => {
  test('TC-13.1: enabling Codex needs no dialog, shows Enabled after a reload and offers it again', async ({
    browser,
  }) => {
    await withOrg(browser, async (org) => {
      await setOrgPlugin(org.page.request, org.orgId, 'codex', false);
      await openOrgPlugins(org);
      await expect(rowOf(org.page, CODEX)).toContainText('Disabled');

      await switchOf(org.page, CODEX).click();
      await expect(org.page.getByRole('dialog')).toHaveCount(0);
      await expect(rowOf(org.page, CODEX)).toContainText('Enabled');

      await org.page.reload();
      await expect(heading(org.page)).toBeVisible();
      await expect(rowOf(org.page, CODEX)).toContainText('Enabled');
      await expect(await addAgentCodexChoice(org)).toBeVisible();
    });
  });
});

test.describe('Connections BR-17: a disabled plugin is left out of the Add connector choices', () => {
  test('TC-17.3: with the connector plugin disabled at the org its row stays and the Add connector choices drop it', async ({
    browser,
  }) => {
    await withOrg(browser, async (org) => {
      await connectFake(org.page, org.projectId, 'token');
      await setOrgPlugin(org.page.request, org.orgId, 'fake', false);
      await openConnections(org.page, org.handle, org.projectId);
      await expect(connectorsList(org.page).getByRole('listitem').filter({ hasText: 'Unavailable' })).not.toHaveCount(
        0,
      );
      const choices = await openAddConnector(org.page);
      await expect(choices.getByRole('radio', { name: 'Claude Code', exact: true })).toBeVisible();
      await expect(choices.getByRole('radio', { name: /^Fake(?! Board)/ })).toHaveCount(0);
    });
  });

  test('TC-17.4: with every plugin disabled at the org the pane says no plugins are available', async ({ browser }) => {
    await withOrg(browser, async (org) => {
      for (const plugin of await listPlugins(pa, { type: 'platform' })) {
        await setOrgPlugin(org.page.request, org.orgId, plugin.id, false);
      }
      await openConnections(org.page, org.handle, org.projectId);
      const choices = await openAddConnector(org.page);
      await expect(choices.getByText('No plugins are available to connect.')).toBeVisible();
    });
  });
});

test.describe('BR-19: an agent is offered only when both levels allow it', () => {
  test('TC-19.4: platform enables Codex, the org disables it: not offered', async ({ browser }) => {
    await withOrg(browser, async (org) => {
      await setOrgPlugin(org.page.request, org.orgId, 'codex', false);
      await expect(await addAgentCodexChoice(org)).toHaveCount(0);
    });
  });

  test('TC-19.5: the org enables Codex, the platform disables it: not offered', async ({ browser }) => {
    await withOrg(browser, async (org) => {
      await setOrgPlugin(org.page.request, org.orgId, 'codex', true);
      await setPlatformPlugin(pa, 'codex', false);
      await expect(await addAgentCodexChoice(org)).toHaveCount(0);
    });
  });

  test('TC-19.6: Codex enabled at both levels is offered', async ({ browser }) => {
    await withOrg(browser, async (org) => {
      await setOrgPlugin(org.page.request, org.orgId, 'codex', true);
      await expect(await addAgentCodexChoice(org)).toBeVisible();
    });
  });
});

test.describe('BR-26: org plugin state is isolated per org', () => {
  test("TC-26.1: org A's page shows only its own state, Codex Disabled", async ({ browser }) => {
    await withOrg(browser, async (orgA) => {
      await withOrg(browser, async (orgB) => {
        await setOrgPlugin(orgA.page.request, orgA.orgId, 'codex', false);

        await openOrgPlugins(orgA);
        await expect(rowOf(orgA.page, CODEX)).toContainText('Disabled');
        await expect(orgA.page.getByText(orgB.handle)).toHaveCount(0);
      });
    });
  });

  test("TC-26.2: org A's admin gets 404 on org B's plugins and org B's Codex row is unchanged", async ({ browser }) => {
    await withOrg(browser, async (orgA) => {
      await withOrg(browser, async (orgB) => {
        const read = await orgA.page.request.get(`/api/orgs/${orgB.orgId}/plugins`);
        const write = await orgA.page.request.patch(`/api/orgs/${orgB.orgId}/plugins/codex`, {
          data: { enabled: false },
        });
        expect(read.status()).toBe(404);
        expect(write.status()).toBe(404);

        await openOrgPlugins(orgB);
        await expect(rowOf(orgB.page, CODEX)).toContainText('Enabled');
      });
    });
  });
});
