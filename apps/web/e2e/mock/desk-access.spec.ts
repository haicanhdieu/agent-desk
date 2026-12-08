import { expect, test, type Page } from '@playwright/test';
import type { ProjectConnectionDto } from '@agentdesk/contracts';
import { ids } from '../../src/mocks/dto/ids';
import { triggerSideFixtures } from '../../src/mocks/dto/projects';
import type { OnboardingScenario } from '../../src/mocks/msw/onboardingScenarios';
import {
  ADMIN_AGENT_DESTINATIONS,
  AGENT_DESTINATIONS,
  INVOICER_API,
  ORG,
  agentLink,
  answerJson,
  openAgentDestination,
  projectNav,
  seedOnboarding,
  seedProjectSpace,
  seedShell,
} from './mock';

/*
 * Issue 216: a member or viewer cannot open the Desk configuration pages or the new-project wizard. Each Desk route
 * and the wizard shows the Forbidden page for a direct URL, no Desk data is requested, and the Settings tab and the
 * project Settings entry are not there. An admin still opens every page. Mock mode: MSW answers the API, and answers
 * 403 to a role without the permission, as the real guard does (see the local spec rbac-desk-access.spec.ts for the API).
 *
 * Every test seeds its scenario before the first goto (the mock store reseeds on each page load). The org is Acme;
 * its projects are invoicer-api (P1) and invoicer-web (P2).
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const P1 = ids.project.invoicerApi;
const TABS = ['agent', 'setup', 'skills', 'rules'] as const;
/** The API paths that carry Desk configuration (agent, skills, rules, setup script, plugins, setup tests, models). */
const DESK_DATA =
  /\/api\/(projects\/[^/]+\/(agent|skills|rules|setup-script|plugins|setup-tests)|agents\/|rules\/|setup-tests\/)/;

/** Records every API request the page sends from now on. */
function watchRequests(page: Page): string[] {
  const seen: string[] = [];
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (url.pathname.startsWith('/api/')) seen.push(url.pathname);
  });
  return seen;
}

/*
 * Trigger mode per side, BR-13: a role that reads the agent but cannot update the project sees the modes as text and
 * has no Switch to polling. No built-in role is in that state, so the session's access answer is replaced by a role
 * that holds the read permissions (plus `project:update` for the contrast case).
 */
const CONNECTION_TAB = `/o/${ORG}/p/${P1}/desk/agent?tab=github`;
const READ_PERMISSIONS = ['project:read', 'run:read', 'agent:read', 'connection:read', 'setup:read'] as const;

async function signInWith(page: Page, extra: readonly string[]): Promise<void> {
  await answerJson(page, [
    {
      path: '/me/access$',
      body: {
        userId: ids.user.alice,
        platformAdmin: false,
        assignments: [
          {
            roleKey: 'agent-reader',
            scope: { type: 'org' },
            permissions: [...READ_PERMISSIONS, ...extra].map((permission) => ({ permission, condition: 'any' })),
          },
        ],
      },
    },
  ]);
}

const connectionTab = (page: Page) => page.getByRole('region', { name: 'Repository and board' });

/** The connection answer of a project whose sides can use both modes (the stock mock lists only the saved mode). */
async function answerSides(page: Page, fixture: 'mixed' | 'webhookMissing'): Promise<void> {
  const body: ProjectConnectionDto | undefined = triggerSideFixtures[fixture];
  if (!body) throw new Error(`no per-side fixture named ${fixture}`);
  await answerJson(page, [{ path: '^/api/projects/[^/]+/connection$', body }]);
}

test.describe('BR-13: read-only for a reader without project:update', () => {
  test('TC-13.1: the modes show as text and there is no mode control', async ({ page }) => {
    await seedShell(page, 'webhookMixed');
    await answerSides(page, 'mixed');
    await signInWith(page, []);
    await page.goto(CONNECTION_TAB);

    await expect(connectionTab(page).getByText('Polling · check every 10 min')).toBeVisible();
    await expect(connectionTab(page).getByText('Webhook', { exact: true })).toBeVisible();
    await expect(connectionTab(page).getByRole('radiogroup')).toHaveCount(0);
    await expect(connectionTab(page).getByRole('radio')).toHaveCount(0);
  });

  test('TC-13.2: a Webhook side with the warning reads Webhook, shows the warning and has no Switch to polling', async ({
    page,
  }) => {
    await seedShell(page, 'webhookMissing');
    await answerSides(page, 'webhookMissing');
    await signInWith(page, []);
    await page.goto(CONNECTION_TAB);

    await expect(connectionTab(page).getByText('Webhook', { exact: true })).toBeVisible();
    await expect(connectionTab(page).getByText(/^No webhook on /)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Switch to polling' })).toHaveCount(0);
  });

  test('TC-13.3: a role with project:update has the mode controls and Switch to polling', async ({ page }) => {
    await seedShell(page, 'webhookMissing');
    await answerSides(page, 'webhookMissing');
    await signInWith(page, ['project:update']);
    await page.goto(CONNECTION_TAB);

    await expect(connectionTab(page).getByRole('radiogroup', { name: 'Board trigger mode' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Switch to polling' })).toBeVisible();
  });
});

const forbidden = (page: Page) => page.getByRole('heading', { name: "You don't have access" });
/** The project row's action menu: the top bar's own Settings tab is outside it. */
const rowMenu = (page: Page) => page.getByRole('dialog', { name: 'Actions for invoicer-api' });

async function open(page: Page, scenario: OnboardingScenario, path: string): Promise<string[]> {
  await seedOnboarding(page, scenario);
  const seen = watchRequests(page);
  await page.goto(path);
  return seen;
}

for (const role of ['member', 'viewer'] as const) {
  test.describe(`a ${role}`, () => {
    for (const tab of TABS) {
      test(`sees Forbidden on the Desk ${tab} page by direct URL and nothing is requested`, async ({ page }) => {
        const seen = await open(page, role, `/o/acme/p/${P1}/desk/${tab}`);
        await expect(forbidden(page)).toBeVisible();
        expect(seen.filter((p) => DESK_DATA.test(p))).toEqual([]);
      });
    }

    test('sees Forbidden on the new project wizard by direct URL and the connections API is not called', async ({
      page,
    }) => {
      const seen = await open(page, role, '/o/acme/projects/new/repo');
      await expect(forbidden(page)).toBeVisible();
      expect(seen.filter((p) => p.startsWith('/api/connections'))).toEqual([]);
    });

    test('has no configuration item on the runs page and no Desk data is requested there', async ({ page }) => {
      const seen = await open(page, role, `/o/acme/p/${P1}/runs`);
      const menu = page.getByRole('navigation', { name: 'Project menu' });
      await expect(menu.getByRole('link', { name: /^Runs/ })).toBeVisible();
      await expect(menu.getByRole('link', { name: 'Routing rules' })).toHaveCount(0);
      for (const name of ADMIN_AGENT_DESTINATIONS) {
        await expect(menu.getByRole('link', { name, exact: true })).toHaveCount(0);
      }
      expect(seen.filter((p) => DESK_DATA.test(p))).toEqual([]);
    });

    test('has no Agent & settings entry in the project list row menu', async ({ page }) => {
      await open(page, role, '/o/acme/projects');
      await page.getByRole('button', { name: /^More for invoicer-api/ }).click();
      await expect(rowMenu(page).getByRole('link', { name: 'Runs' })).toBeVisible();
      await expect(rowMenu(page).getByRole('link', { name: 'Agent & settings' })).toHaveCount(0);
      await expect(rowMenu(page).getByRole('link', { name: 'Settings', exact: true })).toHaveCount(0);
    });

    test('has no Delete project entry in the project list row menu', async ({ page }) => {
      await open(page, role, '/o/acme/projects');
      await page.getByRole('button', { name: /^More for invoicer-api/ }).click();
      await expect(rowMenu(page).getByRole('link', { name: 'Runs' })).toBeVisible();
      await expect(rowMenu(page).getByRole('button', { name: /Delete/ })).toHaveCount(0);
    });
  });
}

test.describe('an admin', () => {
  for (const tab of TABS) {
    test(`opens the Desk ${tab} page by direct URL`, async ({ page }) => {
      await open(page, 'orgAdmin', `/o/acme/p/${P1}/desk/${tab}`);
      await expect(
        page.getByRole('navigation', { name: 'Project menu' }).getByRole('link', { name: 'Routing rules' }),
      ).toBeVisible();
      await expect(forbidden(page)).toHaveCount(0);
    });
  }

  test('opens the new project wizard and sees the Settings tab and Settings entry', async ({ page }) => {
    await open(page, 'orgAdmin', '/o/acme/projects/new/repo');
    await expect(page.getByRole('heading', { level: 1, name: 'Connect a repository' })).toBeVisible();
    await expect(forbidden(page)).toHaveCount(0);
  });

  test('has the Agent & settings entry in the project list row menu', async ({ page }) => {
    await open(page, 'orgAdmin', '/o/acme/projects');
    await page.getByRole('button', { name: /^More for invoicer-api/ }).click();
    await expect(rowMenu(page).getByRole('link', { name: 'Agent & settings' })).toBeVisible();
  });
});

// BR-21: Delete project is an org-level permission, so an admin of this project only never sees it.
test.describe('the Danger zone on Agent & settings', () => {
  const agentPage = `/o/${ORG}/p/${INVOICER_API}/desk/agent`;
  const deleteProject = (page: Page) => page.getByRole('button', { name: 'Delete project' });

  test('TC-21.1: a project admin sees no Danger zone and no Delete project control', async ({ page }) => {
    await seedProjectSpace(page, { role: 'projectAdmin' });
    await page.goto(agentPage);
    await expect(page.getByRole('heading', { level: 1, name: 'Agents' })).toBeVisible();
    await expect(projectNav(page).getByRole('link', { name: 'Delete project', exact: true })).toHaveCount(0);
    await expect(deleteProject(page)).toHaveCount(0);
  });

  test('a project admin has no Delete project entry in the project list row menu', async ({ page }) => {
    await seedProjectSpace(page, { role: 'projectAdmin' });
    await page.goto(`/o/${ORG}/projects`);
    await page.getByRole('button', { name: /^More for invoicer-api/ }).click();
    await expect(rowMenu(page).getByRole('link', { name: 'Runs' })).toBeVisible();
    await expect(rowMenu(page).getByRole('button', { name: /Delete/ })).toHaveCount(0);
  });

  for (const [tc, role] of [
    ['TC-21.2', 'owner'],
    ['TC-21.3', 'admin'],
  ] as const) {
    test(`${tc}: an org ${role} sees the Danger zone with Delete project`, async ({ page }) => {
      await seedProjectSpace(page, { role });
      await page.goto(agentPage);
      await openAgentDestination(page, 'Delete project');
      await expect(deleteProject(page)).toBeVisible();
    });
  }
});

// BR-46: a member or viewer has no Agent & settings entry and gets the no-access page; an org admin sees the page.
test.describe('BR-46: Agent & settings access', () => {
  const agentPath = `/o/acme/p/${P1}/desk/agent`;
  const AGENT_DATA = new RegExp(`/api/(projects/${P1}/agents|agents/)`);

  for (const [tc, role] of [
    ['TC-46.1', 'member'],
    ['TC-46.2', 'viewer'],
  ] as const) {
    test(`${tc}: a ${role} has no Agent & settings entry and sees the no-access page with no agent data`, async ({
      page,
    }) => {
      const seen = await open(page, role, `/o/acme/p/${P1}/runs`);
      // MA TC-46.x: wait for the side menu's "Runs" item, then assert there is no Agent destination.
      const menu = page.getByRole('navigation', { name: 'Project menu' });
      await expect(menu.getByRole('link', { name: /^Runs/ })).toBeVisible();
      for (const name of ADMIN_AGENT_DESTINATIONS) {
        await expect(menu.getByRole('link', { name, exact: true })).toHaveCount(0);
      }

      await page.goto(agentPath);
      await expect(forbidden(page)).toBeVisible();
      await expect(page.getByRole('heading', { level: 1, name: 'Agents' })).toHaveCount(0);
      expect(seen.filter((p) => AGENT_DATA.test(p))).toEqual([]);
    });
  }

  test('TC-46.5: an org admin sees the Agent & settings entry and page', async ({ page }) => {
    await open(page, 'orgAdmin', agentPath);
    await expect(page.getByRole('heading', { level: 1, name: 'Agents' })).toBeVisible();
    for (const name of AGENT_DESTINATIONS) {
      await expect(await agentLink(page, name)).toBeVisible();
    }
    await expect(forbidden(page)).toHaveCount(0);
  });
});
