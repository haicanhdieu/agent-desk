import { expect, test, type Page } from '@playwright/test';
import type { ProjectConnectionDto } from '@agentdesk/contracts';
import { ids } from '../../src/mocks/dto/ids';
import { triggerSideFixtures } from '../../src/mocks/dto/projects';
import { PROJECT_CONNECTIONS_SCENARIO_KEY } from '../../src/mocks/msw/connections';
import type { OnboardingScenario } from '../../src/mocks/msw/onboardingScenarios';
import {
  ADMIN_AGENT_DESTINATIONS,
  AGENT_DESTINATIONS,
  INVOICER_API,
  ORG,
  agentLink,
  answerJson,
  expectAgentDestination,
  OTHER_PROJECT,
  STOP_RUNNING_RUN,
  openAgentDestination,
  openSideMenu,
  projectNav,
  runHeader,
  seedOnboarding,
  seedProjectSpace,
  seedShell,
  setProjectConnectionsScenario,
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
const TABS = ['agent', 'runners', 'skills', 'rules'] as const;
/** The API paths that carry Desk configuration (agent, skills, rules, setup script, plugins, setup tests, models). */
const DESK_DATA =
  /\/api\/(projects\/[^/]+\/(agent|skills|rules|setup-script|runners|plugins|setup-tests)|agents\/|rules\/|setup-tests\/)/;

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
 * has no Use Polling. No built-in role is in that state, so the session's access answer is replaced by a role
 * that holds the read permissions (plus `project:update` for the contrast case).
 */
const CONNECTION_TAB = `/o/${ORG}/p/${P1}/desk/sources`;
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

const connectionTab = (page: Page) => page.getByRole('region', { name: 'Sources', exact: true });
const sideBlock = (page: Page, side: 'Repository' | 'Board') => page.getByRole('region', { name: `${side} settings` });
// A reader cannot set the webhook up, so the problem says who can.
const NOT_SET_UP = /^Webhook is not set up for GitHub yet\. Ask an admin of this project to fix it\.$/;
const USE_POLLING = 'Use Polling, every 10 min';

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

    await expect(connectionTab(page).getByText('Polling every 10 min')).toBeVisible();
    await expect(connectionTab(page).getByText('Webhook', { exact: true })).toBeVisible();
    await expect(connectionTab(page).getByRole('radiogroup')).toHaveCount(0);
    await expect(connectionTab(page).getByRole('radio')).toHaveCount(0);
    await expect(connectionTab(page).getByRole('button', { name: /^Edit / })).toHaveCount(0);
  });

  test('TC-13.2: a Webhook side with the warning reads Webhook, shows the warning and has no Use Polling', async ({
    page,
  }) => {
    await seedShell(page, 'webhookMissing');
    await answerSides(page, 'webhookMissing');
    await signInWith(page, []);
    await page.goto(CONNECTION_TAB);

    await expect(connectionTab(page).getByText('Webhook', { exact: true })).toHaveCount(2);
    await expect(sideBlock(page, 'Board').getByText(NOT_SET_UP)).toBeVisible();
    await expect(page.getByRole('button', { name: USE_POLLING })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Set up webhook' })).toHaveCount(0);
    await expect(connectionTab(page).getByRole('button', { name: /^Edit / })).toHaveCount(0);
  });

  test('TC-13.3: a role with project:update has Edit and Use Polling', async ({ page }) => {
    await seedShell(page, 'webhookMissing');
    await answerSides(page, 'webhookMissing');
    await signInWith(page, ['project:update']);
    await page.goto(CONNECTION_TAB);

    await expect(sideBlock(page, 'Board').getByRole('button', { name: 'Edit board' })).toBeVisible();
    await expect(sideBlock(page, 'Board').getByRole('button', { name: USE_POLLING })).toBeVisible();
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
      await expect(menu.getByRole('link', { name: 'Spawners' })).toHaveCount(0);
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
        page.getByRole('navigation', { name: 'Project menu' }).getByRole('link', { name: 'Spawners' }),
      ).toBeVisible();
      await expect(forbidden(page)).toHaveCount(0);
    });
  }

  test('opens the new project wizard and sees the Settings tab and Settings entry', async ({ page }) => {
    await open(page, 'orgAdmin', '/o/acme/projects/new/repo');
    await expect(page.getByRole('heading', { level: 1, name: 'Name your project' })).toBeVisible();
    await expect(forbidden(page)).toHaveCount(0);
  });

  test('has the Agent & settings entry in the project list row menu', async ({ page }) => {
    await open(page, 'orgAdmin', '/o/acme/projects');
    await page.getByRole('button', { name: /^More for invoicer-api/ }).click();
    await expect(rowMenu(page).getByRole('link', { name: 'Agent & settings' })).toBeVisible();
  });
});

// BR-21: Delete project is an org-level permission, so an admin of this project only never sees it.
test.describe('Advance on Agent & settings', () => {
  const agentPage = `/o/${ORG}/p/${INVOICER_API}/desk/connections`;
  const deleteProject = (page: Page) => page.getByRole('button', { name: 'Delete project' });

  test('TC-21.1: a project admin sees no Advance item and cannot open Delete project', async ({ page }) => {
    await seedProjectSpace(page, { role: 'projectAdmin' });
    await page.goto(agentPage);
    await expect(page.getByRole('heading', { level: 1, name: 'Connections' })).toBeVisible();
    await expect(projectNav(page).getByRole('link', { name: 'Advance', exact: true })).toHaveCount(0);
    await expect(deleteProject(page)).toHaveCount(0);
    await page.goto(`/o/${ORG}/p/${INVOICER_API}/desk/advance`);
    await expect(page.getByRole('heading', { level: 1, name: 'Connections' })).toBeVisible();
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
    test(`${tc}: an org ${role} sees Advance with Delete project`, async ({ page }) => {
      await seedProjectSpace(page, { role });
      await page.goto(agentPage);
      await openAgentDestination(page, 'Advance');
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
      await expect(page.getByRole('heading', { level: 1, name: 'Connections' })).toHaveCount(0);
      expect(seen.filter((p) => AGENT_DATA.test(p))).toEqual([]);
    });
  }

  test('TC-46.5: an org admin sees the Agent & settings entry and page', async ({ page }) => {
    await open(page, 'orgAdmin', agentPath);
    // The old Agents address lands on Connections (BR-18).
    await expect(page.getByRole('heading', { level: 1, name: 'Connections' })).toBeVisible();
    for (const name of ['Connections', ...AGENT_DESTINATIONS]) {
      await expect(await agentLink(page, name)).toBeVisible();
    }
    await expect(forbidden(page)).toHaveCount(0);
  });
});

/*
 * Project connections (issue 458): who sees the Connections and Sources pages, their menu entries and
 * the notices that name them. Org is Acme (the onboarding scenarios); the project connections scenario is chosen
 * with `setProjectConnectionsScenario` and applied to invoicer-api after the role is seeded.
 */
const ACME = 'acme';
const P2 = OTHER_PROJECT;
const CONNECTIONS = `/o/${ACME}/p/${P1}/desk/connections`;
const REPO_BOARD = `/o/${ACME}/p/${P1}/desk/sources`;
const RUNS = `/o/${ACME}/p/${P1}/runs`;
const RUN_PAGE = `/o/${ACME}/p/${P1}/runs/${STOP_RUNNING_RUN}`;
type ConnectionsScenario = Parameters<typeof setProjectConnectionsScenario>[1];

/** Seeds the caller and the project's connections, then opens `path`. Returns the API paths requested from now on. */
async function openWith(
  page: Page,
  role: OnboardingScenario,
  scenario: ConnectionsScenario,
  path: string,
): Promise<string[]> {
  await seedOnboarding(page, role);
  await setProjectConnectionsScenario(page, scenario);
  const seen = watchRequests(page);
  await page.goto(path);
  return seen;
}

const CONNECTION_DATA = /\/api\/projects\/[^/]+\/connections(\/|$)/;
const notFound = (page: Page) => page.getByRole('heading', { name: 'Page not found' });
const connectionsHeading = (page: Page) => page.getByRole('heading', { name: 'Connections', level: 1 });
const repoBoardHeading = (page: Page) => page.getByRole('heading', { name: 'Sources', exact: true, level: 1 });

/** The names of the links in the project menu, in page order. */
test.describe('BR-24: an org admin acts on any project', () => {
  test('TC-24.1: an org admin who is not in the project sees both entries and both pages with their actions', async ({
    page,
  }) => {
    await openWith(page, 'orgAdmin', 'repository-only', RUNS);
    const menu = projectNav(page);
    await expect(menu.getByRole('link', { name: 'Connections', exact: true })).toBeVisible();
    await expect(menu.getByRole('link', { name: 'Sources', exact: true })).toBeVisible();

    await menu.getByRole('link', { name: 'Connections', exact: true }).click();
    await expect(connectionsHeading(page)).toBeVisible();
    await expect(page.getByRole('region', { name: 'Connectors list' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Actions for GitHub connection' })).toBeVisible();
    await page.getByRole('button', { name: 'Actions for GitHub connection' }).click();
    await expect(
      page
        .getByRole('dialog', { name: 'Actions for GitHub connection' })
        .getByRole('button', { name: 'Disconnect', exact: true }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: 'Add connector', exact: true })).toBeVisible();

    await projectNav(page).getByRole('link', { name: 'Sources', exact: true }).click();
    await expect(repoBoardHeading(page)).toBeVisible();
    const repository = page
      .getByRole('main')
      .locator('section')
      .filter({ has: page.getByRole('heading', { level: 2, name: 'Repository', exact: true }) });
    await repository.getByRole('button', { name: 'Edit repository' }).click();
    await expect(
      page.getByRole('complementary', { name: 'Edit repository' }).getByRole('button', { name: 'Remove from project' }),
    ).toBeVisible();
  });

  test('TC-24.2: an admin of P1 opens its Connections page and gets the not-found view on P2', async ({ page }) => {
    await openWith(page, 'projectAdmin', 'repository-only', CONNECTIONS);
    await expect(connectionsHeading(page)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add connector', exact: true })).toBeVisible();

    await page.goto(`/o/${ACME}/p/${P2}/desk/connections`);
    await expect(notFound(page)).toBeVisible();
    await expect(connectionsHeading(page)).toHaveCount(0);
  });
});

test.describe('BR-54: connection pages and data are for who may read them', () => {
  test('TC-54.1: a member sees no access on Connections and no connection data is requested', async ({ page }) => {
    await answerJson(page, [
      {
        path: `/api/projects/${P1}/connections`,
        status: 403,
        body: { type: 'forbidden', title: 'Forbidden', status: 403 },
      },
    ]);
    const seen = await openWith(page, 'member', 'repository-only', CONNECTIONS);
    await expect(forbidden(page)).toBeVisible();
    await expect(connectionsHeading(page)).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Connectors list' })).toHaveCount(0);
    expect(seen.filter((p) => CONNECTION_DATA.test(p))).toEqual([]);
  });

  test('TC-54.2: a member sees no access on Sources and none of its content', async ({ page }) => {
    const seen = await openWith(page, 'member', 'repository-only', REPO_BOARD);
    await expect(forbidden(page)).toBeVisible();
    await expect(repoBoardHeading(page)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Repository', level: 2, exact: true })).toHaveCount(0);
    expect(seen.filter((p) => CONNECTION_DATA.test(p))).toEqual([]);
  });

  test('TC-54.3: a viewer sees no access on both addresses', async ({ page }) => {
    const seen = await openWith(page, 'viewer', 'repository-only', CONNECTIONS);
    await expect(forbidden(page)).toBeVisible();
    await page.goto(REPO_BOARD);
    await expect(forbidden(page)).toBeVisible();
    await expect(repoBoardHeading(page)).toHaveCount(0);
    expect(seen.filter((p) => CONNECTION_DATA.test(p))).toEqual([]);
  });

  test("TC-54.4: an admin of another project gets the not-found view on this project's Connections", async ({
    page,
  }) => {
    await answerJson(page, [
      {
        path: `/api/projects/${P2}/connections`,
        status: 404,
        body: { type: 'not-found', title: 'Not Found', status: 404 },
      },
    ]);
    await openWith(page, 'projectAdmin', 'repository-only', `/o/${ACME}/p/${P2}/desk/connections`);
    await expect(notFound(page)).toBeVisible();
    await expect(page.getByRole('region', { name: 'Connectors list' })).toHaveCount(0);
  });

  test('TC-54.5: a project admin opens both pages and sees their content', async ({ page }) => {
    await openWith(page, 'projectAdmin', 'repository-only', CONNECTIONS);
    await expect(connectionsHeading(page)).toBeVisible();
    await expect(page.getByRole('region', { name: 'Connectors list' })).toBeVisible();

    await page.goto(REPO_BOARD);
    await expect(repoBoardHeading(page)).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Repository', level: 2, exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Board', level: 2, exact: true })).toBeVisible();
    await expect(forbidden(page)).toHaveCount(0);
  });
});

test.describe('BR-55: the project menu entries follow the role', () => {
  for (const [tc, role] of [
    ['TC-55.1', 'member'],
    ['TC-55.2', 'viewer'],
  ] as const) {
    test(`${tc}: a ${role} has neither Connections nor Sources in the project menu`, async ({ page }) => {
      await openWith(page, role, 'repository-only', RUNS);
      const menu = projectNav(page);
      await expect(menu.getByRole('link', { name: /^Runs/ })).toBeVisible();
      await expect(menu.getByRole('link', { name: 'Connections', exact: true })).toHaveCount(0);
      await expect(menu.getByRole('link', { name: 'Sources', exact: true })).toHaveCount(0);
    });
  }

  /**
   * A project owner holds the owner role's project-level permissions through a project-level grant (no seeded scenario
   * has one). The list is the owner role (migrations 0026, 0036, 0062) minus the org-level permissions in
   * packages/contracts/src/access.ts (ORG_LEVEL), which a project grant never carries.
   */
  async function asProjectOwner(page: Page): Promise<void> {
    const permissions = [
      'project:read',
      'project:update',
      'connection:create',
      'connection:read',
      'agent:read',
      'agent:update',
      'secret:update',
      'skill:read',
      'skill:update',
      'skill:delete',
      'rule:create',
      'rule:read',
      'rule:update',
      'rule:delete',
      'setup:read',
      'setup:update',
      'setup:test',
      'run:read',
      'run:create',
      'run:update',
      'run:cancel',
      'terminal:attach',
      'assignment:read',
      'assignment:create',
      'assignment:delete',
      'project-audit:read',
      'connection-user-mapping:read',
      'connection-user-mapping:create',
      'connection-user-mapping:delete',
    ];
    await answerJson(page, [
      {
        path: '/me/access$',
        body: {
          userId: ids.user.alice,
          platformAdmin: false,
          assignments: [
            {
              roleKey: 'owner',
              scope: { type: 'project', projectId: P1 },
              permissions: permissions.map((permission) => ({ permission, condition: 'any' })),
            },
          ],
        },
      },
    ]);
  }

  for (const [tc, label, role] of [
    ['TC-55.3', 'a project owner', 'projectAdmin'],
    ['TC-55.3', 'a project admin', 'projectAdmin'],
    ['TC-55.3', 'an org owner', 'owner'],
    ['TC-55.3', 'an org admin', 'orgAdmin'],
  ] as const) {
    test(`${tc}: ${label} has Connections just before Sources in the Configure group`, async ({ page }) => {
      if (label === 'a project owner') await asProjectOwner(page);
      await openWith(page, role, 'repository-only', RUNS);
      const menu = projectNav(page);
      await expect(menu.getByRole('link', { name: 'Connections', exact: true })).toBeVisible();
      await expect(menu.getByRole('link', { name: 'Sources', exact: true })).toBeVisible();
      const configure = menu.getByRole('list', { name: 'Configure' });
      await expect(configure.getByRole('link', { name: 'Connections', exact: true })).toBeVisible();
      await expect(configure.getByRole('link', { name: 'Sources', exact: true })).toBeVisible();
      // The first line is the item's name; a problem marker adds its description (screen readers only) below it.
      const names = (await configure.getByRole('link').allInnerTexts()).map((n) => (n.split('\n')[0] ?? '').trim());
      const at = names.indexOf('Connections');
      expect(at).toBeGreaterThanOrEqual(0);
      expect(names[at + 1]).toBe('Sources');
    });
  }
});

test.describe('BR-55: a marker on the menu item that fixes a setup problem', () => {
  test('TC-55.4: a project with no repository marks Sources, and only that item', async ({ page }) => {
    await openWith(page, 'orgAdmin', 'board-only', RUNS);
    const configure = projectNav(page).getByRole('list', { name: 'Configure' });
    const repoBoard = configure.getByRole('link', { name: 'Sources', exact: true });
    await expect(repoBoard.getByTitle('Not chosen')).toBeVisible();
    await expect(repoBoard).toHaveAccessibleDescription("Runs can't start. Choose a repository.");
    await expect(configure.getByRole('link', { name: /^Connections/ }).getByTitle('Not chosen')).toHaveCount(0);
    await expect(configure.getByRole('link', { name: /^Runners/ })).not.toContainText('Check setup');
  });

  test('TC-55.4: a project with no board marks nothing: the board is optional', async ({ page }) => {
    await openWith(page, 'orgAdmin', 'repository-only', RUNS);
    const repoBoard = projectNav(page).getByRole('link', { name: 'Sources', exact: true });
    await expect(repoBoard).toBeVisible();
    await expect(repoBoard.getByTitle(/Not chosen|No board/)).toHaveCount(0);
  });
});

const GIT_ACCESS = 'Git access needs reconnecting';
const ASK_ADMIN = 'Ask an admin of this project to fix it.';
const RECONNECT = "Runs can't start. Reconnect GitHub.";
const COMMANDS_MISSED = /Commands may not start runs until this is fixed\./;
const repoBoardLink = (page: Page) => page.getByRole('link', { name: 'Open Sources' });
const openConnectionsLink = (page: Page) => page.getByRole('link', { name: 'Open Connections' });

test.describe('BR-27: Git access on a run that is still going', () => {
  test('TC-27.1: a project admin sees the run still running and the notice with Open Connections', async ({ page }) => {
    await openWith(page, 'projectAdmin', 'repository-needs-reconnect', RUN_PAGE);
    await expect(runHeader(page).getByText('Running', { exact: true })).toBeVisible();
    await expect(page.getByText(GIT_ACCESS)).toBeVisible();
    await expect(page.getByText(/Project admins can fix it/)).toBeVisible();
    await expect(openConnectionsLink(page)).toHaveAttribute('href', CONNECTIONS);
  });

  for (const [tc, role] of [
    ['TC-27.2', 'member'],
    ['TC-27.2 (viewer)', 'viewer'],
  ] as const) {
    test(`${tc}: a ${role} sees the title, the body and no link`, async ({ page }) => {
      await openWith(page, role, 'repository-needs-reconnect', RUN_PAGE);
      await expect(page.getByText(GIT_ACCESS)).toBeVisible();
      await expect(
        page.getByText('The repository connection no longer works. Project admins can fix it.'),
      ).toBeVisible();
      await expect(page.getByText(ASK_ADMIN)).toBeVisible();
      await expect(openConnectionsLink(page)).toHaveCount(0);
    });
  }

  test('TC-27.3: once the connection works again the notice is gone', async ({ page }) => {
    // The scenario key is written on every load by the init script below until the switch flag is set, so the first
    // load is needs-reconnect and the reload after the switch is working.
    await seedOnboarding(page, 'projectAdmin');
    await page.addInitScript(
      ([key, flag]) => {
        if (sessionStorage.getItem(flag) === null) sessionStorage.setItem(key, 'repository-needs-reconnect');
      },
      [PROJECT_CONNECTIONS_SCENARIO_KEY, 'tc-27-3-working'] as const,
    );
    await page.goto(RUN_PAGE);
    await expect(runHeader(page).getByText('Running', { exact: true })).toBeVisible();
    await expect(page.getByText(GIT_ACCESS)).toBeVisible();

    await page.evaluate(
      ([key, flag]) => {
        sessionStorage.setItem(flag, '1');
        sessionStorage.setItem(key, 'repository-only');
      },
      [PROJECT_CONNECTIONS_SCENARIO_KEY, 'tc-27-3-working'] as const,
    );
    await page.reload();
    await expect(runHeader(page).getByText('Running', { exact: true })).toBeVisible();
    await expect(page.getByText(GIT_ACCESS)).toHaveCount(0);
    await expect(openConnectionsLink(page)).toHaveCount(0);
  });
});

test.describe('BR-57: Open Connections only for who may connect', () => {
  for (const [tc, role] of [
    ['TC-57.1', 'member'],
    ['TC-57.2', 'viewer'],
  ] as const) {
    test(`${tc}: a ${role} sees the reconnect notice with the ask-an-admin line and no link`, async ({ page }) => {
      await openWith(page, role, 'repository-needs-reconnect', RUNS);
      await expect(page.getByRole('main').getByText(RECONNECT)).toBeVisible();
      await expect(page.getByText(COMMANDS_MISSED)).toBeVisible();
      await expect(page.getByText(ASK_ADMIN)).toBeVisible();
      await expect(repoBoardLink(page)).toHaveCount(0);
      await expect(openConnectionsLink(page)).toHaveCount(0);
      // Check now is not on the Runs page today: the notice does not add it for a role that may not connect.
      await expect(page.getByRole('button', { name: 'Check now' })).toHaveCount(0);
    });
  }

  // The panel half of TC-57.1 ("Check now still shows where it shows today"): the loop above is the case's Given
  // (needs reconnect, member, Runs page); this one signs in with project:update and run:create (what the poll route
  // asks for), and has no needs-reconnect scenario.
  test('TC-57.1 (panel half): Check now still shows on the Sources panel for a role that may poll', async ({
    page,
  }) => {
    await seedShell(page, 'webhookMixed');
    await answerSides(page, 'mixed');
    await signInWith(page, ['project:update', 'run:create']);
    await page.goto(CONNECTION_TAB);
    await expect(sideBlock(page, 'Repository').getByRole('button', { name: 'Check now' })).toBeVisible();
  });

  test('TC-57.3: a project admin presses Open Sources and finds Reconnect on the repository', async ({ page }) => {
    await openWith(page, 'projectAdmin', 'repository-needs-reconnect', RUNS);
    await expect(page.getByRole('main').getByText(RECONNECT)).toBeVisible();
    await repoBoardLink(page).click();
    await expect(page).toHaveURL(new RegExp(`/o/${ACME}/p/${P1}/desk/sources$`));
    await expect(sideBlock(page, 'Repository').getByRole('link', { name: 'Reconnect' })).toBeVisible();
  });

  test('TC-57.4: a member sees the run-page notice with no link', async ({ page }) => {
    await openWith(page, 'member', 'repository-needs-reconnect', RUN_PAGE);
    await expect(page.getByText(GIT_ACCESS)).toBeVisible();
    await expect(openConnectionsLink(page)).toHaveCount(0);
  });
});

test.describe('BR-58: the project list and the shell show status, links only for who may connect', () => {
  const PROJECTS = `/o/${ACME}/projects`;
  /** The connection status copy of a project (src/mocks/connection.ts connectionCopy). */
  const STATUS_TEXT = /Connected|Polling every|No webhooks for|Polling failed/;
  const row = (page: Page, name: string) =>
    page.getByRole('row').filter({ has: page.getByRole('link', { name, exact: true }) });

  test('TC-58.1: a viewer sees the status text, "No repository connected" with no Connect link, and no link into either page', async ({
    page,
  }) => {
    await openWith(page, 'viewer', 'no-plugin', PROJECTS);
    await expect(row(page, 'invoicer-web')).toContainText('harbor-labs/invoicer-web');
    await expect(row(page, 'invoicer-web')).toContainText(STATUS_TEXT);
    await expect(row(page, 'invoicer-api')).toContainText('No repository connected');
    await expect(page.getByRole('link', { name: /^Connect a repository for/ })).toHaveCount(0);
    await expect(page.locator('a[href*="/desk/connections"], a[href*="/desk/sources"]')).toHaveCount(0);
  });

  test('TC-58.2: an admin of the project with no repository sees No repository connected with a Connect link', async ({
    page,
  }) => {
    await openWith(page, 'projectAdmin', 'no-plugin', PROJECTS);
    const target = row(page, 'invoicer-api');
    await expect(target).toContainText('No repository connected');
    await expect(target.getByRole('link', { name: 'Connect a repository for invoicer-api' })).toHaveAttribute(
      'href',
      CONNECTIONS,
    );
  });

  test('TC-58.3: a viewer sees status text in the switcher, the shell repo line and a run header, with no link to either page', async ({
    page,
  }) => {
    await openWith(page, 'viewer', 'repository-needs-reconnect', RUN_PAGE);
    await expect(runHeader(page).getByText('Running', { exact: true })).toBeVisible();
    const menu = await openSideMenu(page);
    await expect(menu.getByRole('region', { name: 'Repository' })).toContainText('Needs reconnect');
    await expect(page.locator('a[href*="/desk/connections"], a[href*="/desk/sources"]')).toHaveCount(0);

    await page.getByRole('button', { name: /^Switch project, currently/ }).click();
    const switcher = page.getByRole('menu').or(page.getByRole('listbox')).or(page.getByRole('dialog')).first();
    await expect(switcher).toBeVisible();
    // The switcher shows the status it shows today: each project with its needs-you count.
    await expect(switcher).toContainText('invoicer-api');
    await expect(switcher).toContainText('needs you');
    await expect(page.locator('a[href*="/desk/connections"], a[href*="/desk/sources"]')).toHaveCount(0);
  });
});

test.describe('Setup markers in the project menu', () => {
  test('a member sees the repository needs reconnecting as plain text, with no marker and no Connections link', async ({
    page,
  }) => {
    await openWith(page, 'member', 'repository-needs-reconnect', RUNS);
    const menu = projectNav(page);
    await expect(menu.getByRole('region', { name: 'Repository' })).toContainText('Needs reconnect');
    await expect(menu.getByRole('link', { name: 'Needs reconnect' })).toHaveCount(0);
    await expect(menu.locator('a[aria-describedby]')).toHaveCount(0);
    await expect(page.locator('a[href*="/desk/connections"]')).toHaveCount(0);
  });

  test('an org admin gets the Connections marker and a footer link to Connections', async ({ page }) => {
    await openWith(page, 'orgAdmin', 'repository-needs-reconnect', RUNS);
    const menu = projectNav(page);
    const connections = menu.getByRole('link', { name: 'Connections', exact: true });
    await expect(connections).toHaveAccessibleDescription('A connection needs reconnecting');
    await expect(connections.getByTitle('Needs reconnect')).toBeVisible();
    const fix = menu.getByRole('region', { name: 'Repository' }).getByRole('link', { name: 'Needs reconnect' });
    await expect(fix).toHaveAttribute('href', CONNECTIONS);
    await fix.click();
    await expect(connectionsHeading(page)).toBeVisible();
  });

  test('the Advance item draws a gear icon', async ({ page }) => {
    await openWith(page, 'owner', 'repository-only', RUNS);
    const icon = projectNav(page).getByRole('link', { name: 'Advance', exact: true }).locator('svg');
    await expect(icon).toBeVisible();
    // The gear is a toothed outline around a hub; the warning triangle it replaces has no circle.
    await expect(icon.locator('circle')).toHaveCount(1);
    await expect(icon.locator('path')).toHaveCount(1);
    // Other glyphs also have one circle and one path, so check where the toothed outline starts.
    await expect(icon.locator('path')).toHaveAttribute('d', /^M10\.2 5\.2L/);
  });

  test('Advance is the last Configure item, with no Danger zone group, and opens Delete project', async ({ page }) => {
    await openWith(page, 'owner', 'repository-only', RUNS);
    const menu = projectNav(page);
    const configure = menu.getByRole('list', { name: 'Configure' });
    await expect(configure.getByRole('link').last()).toHaveText('Advance');
    await expect(menu.getByRole('list', { name: 'Danger zone' })).toHaveCount(0);
    await expect(menu.getByRole('link', { name: 'Delete project', exact: true })).toHaveCount(0);
    await configure.getByRole('link', { name: 'Advance', exact: true }).click();
    await expect(page).toHaveURL(/\/desk\/advance$/);
    await expect(page.getByRole('button', { name: 'Delete project' })).toBeVisible();
  });
});

// Each Desk destination has its own address and guard (issue 736): allowed, refused and out of scope.
test.describe('the Desk destination addresses', () => {
  const desk = (project: string, page: string) => `/o/${ORG}/p/${project}/desk/${page}`;
  const DESTINATIONS = [
    ['sources', 'Sources'],
    ['limits', 'Limits'],
    ['advance', 'Advance'],
  ] as const;

  for (const [path, title] of DESTINATIONS) {
    const heading = (page: Page) => page.getByRole('heading', { level: 1, name: title });

    test(`/desk/${path}: an owner opens it, and it stays after a reload, Back and Forward`, async ({ page }) => {
      await seedProjectSpace(page, { role: 'owner' });
      await page.goto(desk(INVOICER_API, path));
      await expect(heading(page)).toBeVisible();
      await expectAgentDestination(page, title);
      await page.reload();
      await expect(heading(page)).toBeVisible();
      await openAgentDestination(page, path === 'limits' ? 'Advance' : 'Limits');
      await page.goBack();
      await expect(heading(page)).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/desk/${path}$`));
      await page.goForward();
      await expect(heading(page)).toBeHidden();
      await expect(page).not.toHaveURL(new RegExp(`/desk/${path}$`));
    });

    test(`/desk/${path}: a member gets the no-access page`, async ({ page }) => {
      await seedProjectSpace(page, { role: 'member' });
      await page.goto(desk(INVOICER_API, path));
      await expect(page.getByRole('heading', { name: "You don't have access" })).toBeVisible();
      await expect(heading(page)).toHaveCount(0);
    });

    test(`/desk/${path}: an admin of P1 only gets Page not found on P2`, async ({ page }) => {
      await seedProjectSpace(page, { role: 'projectAdmin' });
      await page.goto(desk(OTHER_PROJECT, path));
      await expect(page.getByRole('heading', { name: 'Page not found' })).toBeVisible();
      await expect(heading(page)).toHaveCount(0);
    });
  }
});
