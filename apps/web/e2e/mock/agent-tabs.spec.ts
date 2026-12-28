import { expect, test, type Page } from '@playwright/test';
import type { ProjectConnectionDto, ProviderDto, WebhookReadyDto } from '@agentdesk/contracts';
import { triggerSideFixtures } from '../../src/mocks/dto/projects';
import { providerFixtures } from '../../src/mocks/dto/providers';
import {
  INVOICER_API,
  ORG,
  TRANSCRIPT_TIMED_OUT_RUN,
  agentLink,
  agentPanel,
  answerJson,
  answerRequest,
  currentProjectItem,
  expectAgentDestination,
  openAgentDestination,
  projectNav,
  seedAgents,
  seedOnboarding,
  seedProjectSpace,
  setProjectConnectionsScenario,
} from './mock';
import { closeSelect, expectMode, openSelect, paneSelect } from '../select';

/*
 * Agent & settings destinations (ADR-0111, BR-55 to BR-60). The three destinations that stay after the Agents destination
 * moved into Connections (merge-agents-into-connectors BR-20) are links in the project sidebar, not a tab strip, and the
 * one showing is chosen by `?tab=`. The mock store reseeds on
 * every page load, so a test opens the page once and moves between destinations by click; only the cases about the
 * address itself open an address.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const deskPage = `/o/${ORG}/p/${INVOICER_API}/desk`;
const projectBase = `/o/${ORG}/p/${INVOICER_API}`;

/** The destinations of the project sidebar that have their own `/desk/` address, in menu order. */
const DESTINATIONS = ['Sources', 'Limits', 'Advance'] as const;
const connectionsPage = `/o/${ORG}/p/${INVOICER_API}/desk/connections`;
/** The page heading of Connections, where the old Agents destination now lives. */
const connectionsHeading = (page: Page) => page.getByRole('heading', { level: 1, name: 'Connections', exact: true });
const limitsField = (page: Page) => page.getByRole('region', { name: 'Live runs', exact: true });
const boardBlock = (page: Page) => page.getByRole('region', { name: 'Board settings', exact: true });
const deleteProject = (page: Page) => page.getByRole('button', { name: 'Delete project' });
const addConnector = (page: Page) => page.getByRole('button', { name: 'Add connector' });
const editLive = (page: Page) => page.getByRole('button', { name: 'Edit live runs', exact: true });
const idleField = (page: Page) => page.getByLabel('Pause after no activity', { exact: true });

async function openAgentPage(page: Page, path = 'sources', title = 'Sources'): Promise<void> {
  await page.goto(`${deskPage}/${path}`);
  // Each destination titles the page (#365): /desk/limits opens the page titled Limits.
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
}

/** Opens Connections by its address, once the list's own heading shows. */
async function openConnections(page: Page): Promise<void> {
  await page.goto(connectionsPage);
  await expect(connectionsHeading(page)).toBeVisible();
}

/** Add connector, then the Claude plugin: the pane moves on to the agent form at once (Space, as the phone viewport covers the radio). */
async function pickAgentPlugin(page: Page): Promise<void> {
  await addConnector(page).click();
  const radio = page.getByRole('complementary').getByRole('radio', { name: /^Claude/ });
  await radio.focus();
  await page.keyboard.press('Space');
  await expect(page.getByRole('complementary').getByRole('textbox', { name: 'Subscription token' })).toBeVisible();
}

test.describe('BR-55: the Project menu destinations', () => {
  test('TC-55.1: opens on Sources with three destinations in the sidebar, no Agents entry and only its panel (TC-20.1, TC-20.4)', async ({
    page,
  }) => {
    await openAgentPage(page);
    const menu = projectNav(page);
    for (const name of DESTINATIONS) await expect(await agentLink(page, name)).toBeVisible();
    await expect(menu.getByRole('link', { name: 'Agents', exact: true })).toHaveCount(0);
    await expect(menu.getByRole('list', { name: 'Configure' })).toBeVisible();
    await expect(menu.getByRole('list', { name: 'Danger zone' })).toHaveCount(0);
    await expect(currentProjectItem(page)).toHaveText('Sources');
    await expect(page.getByRole('tablist', { name: 'Agent and project settings' })).toHaveCount(0);
    await expect(page.getByRole('tabpanel')).toHaveCount(0);
    await expect(agentPanel(page, 'Sources')).toBeVisible();
    await expect(limitsField(page)).toHaveCount(0);
    await expect(boardBlock(page)).toBeVisible();
    await expect(deleteProject(page)).toHaveCount(0);
  });

  test('the page is named Sources in the sidebar, page title, breadcrumb and region label (#736)', async ({ page }) => {
    await openAgentPage(page);
    await expect(currentProjectItem(page)).toHaveText('Sources');
    await expect(page.getByRole('heading', { level: 1, name: 'Sources', exact: true })).toBeVisible();
    await expect(page).toHaveTitle('Sources · invoicer-api · Agent Desk');
    const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' });
    await expect(crumbs.getByText('Sources', { exact: true })).toBeVisible();
    await expect(agentPanel(page, 'Sources')).toBeVisible();
    await expect(page.getByText('Repository and board', { exact: true })).toHaveCount(0);
  });

  test('the line under the Sources title says what the page is for (#736)', async ({ page }) => {
    await openAgentPage(page);
    const title = page.getByRole('heading', { level: 1, name: 'Sources', exact: true });
    const header = title.locator('xpath=ancestor::header[1]');
    await expect(
      header.getByText(
        'Choose the repository agents work in and, if you like, a board where jobs are described. A command in a comment on either one can start a run.',
        { exact: true },
      ),
    ).toBeVisible();
  });

  test('TC-55.2: each destination shows only its own content (TC-20.1, TC-20.2, TC-20.3)', async ({ page }) => {
    await openAgentPage(page);
    await expect(currentProjectItem(page)).toHaveText('Sources');
    // #365: the supporting copy is the page header's row, above the details, and the panel draws no heading of its own.
    const connectionTitle = page.getByRole('heading', { level: 1, name: 'Sources', exact: true });
    await expect(connectionTitle.locator('xpath=ancestor::header[1]')).toContainText(
      'Choose the repository agents work in and, if you like, a board where jobs are described. A command in a comment on either one can start a run.',
    );
    await expect(page.getByRole('heading', { level: 2, name: 'Sources' })).toHaveCount(0);
    await expect(boardBlock(page)).toBeVisible();
    await expect(connectionsHeading(page)).toHaveCount(0);
    await expect(limitsField(page)).toHaveCount(0);

    await openAgentDestination(page, 'Limits');
    await expect(currentProjectItem(page)).toHaveText('Limits');
    await expect(limitsField(page)).toBeVisible();
    await expect(boardBlock(page)).toHaveCount(0);
    await expect(connectionsHeading(page)).toHaveCount(0);

    await openAgentDestination(page, 'Advance');
    await expect(currentProjectItem(page)).toHaveText('Advance');
    await expect(deleteProject(page).first()).toBeVisible();
    await expect(limitsField(page)).toHaveCount(0);

    await openAgentDestination(page, 'Sources');
    await expect(currentProjectItem(page)).toHaveText('Sources');
    await expect(boardBlock(page)).toBeVisible();
    await expect(deleteProject(page)).toHaveCount(0);
  });
});

test.describe('BR-56: destination URLs and keyboard', () => {
  test('TC-56.1: the address shows /desk/sources, /desk/limits, /desk/advance and then /desk/sources again (TC-20.1, TC-20.2, TC-20.3)', async ({
    page,
  }) => {
    await openAgentPage(page);
    await expect(page).toHaveURL(/\/desk\/sources$/);
    await openAgentDestination(page, 'Limits');
    await expect(page).toHaveURL(/\/desk\/limits$/);
    await openAgentDestination(page, 'Advance');
    await expect(page).toHaveURL(/\/desk\/advance$/);
    await openAgentDestination(page, 'Sources');
    await expect(page).toHaveURL(/\/desk\/sources$/);
  });

  test('TC-56.2: Back from Limits shows Sources and the address is /desk/sources', async ({ page }) => {
    await openAgentPage(page);
    await openAgentDestination(page, 'Limits');
    await expectAgentDestination(page, 'Limits');
    await page.goBack();
    await expectAgentDestination(page, 'Sources');
    await expect(page).toHaveURL(/\/desk\/sources$/);
  });

  test('TC-56.3: the address /desk/limits opens Limits (TC-20.2)', async ({ page }) => {
    await openAgentPage(page, 'limits', 'Limits');
    await expectAgentDestination(page, 'Limits');
    await expect(limitsField(page)).toBeVisible();
  });

  test('TC-56.4: Tab and Enter move through the destination links and open one', async ({ page }) => {
    await openAgentPage(page);
    const menu = projectNav(page);
    // The project Connections entry sits right before Sources in the menu.
    await menu.getByRole('link', { name: 'Connections', exact: true }).focus();
    await page.keyboard.press('Tab');
    await expect(menu.getByRole('link', { name: 'Sources', exact: true })).toBeFocused();
    // Dependency order: Runners, Skills and Spawners come before Limits.
    for (const name of ['Runners', 'Skills', 'Spawners']) {
      await page.keyboard.press('Tab');
      await expect(menu.getByRole('link', { name, exact: true })).toBeFocused();
    }
    await page.keyboard.press('Tab');
    const limits = menu.getByRole('link', { name: 'Limits', exact: true });
    await expect(limits).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/desk\/limits$/);
    await expectAgentDestination(page, 'Limits');
  });
});

test.describe('legacy ?tab addresses', () => {
  for (const [tab, path, title] of [
    ['github', 'sources', 'Sources'],
    ['limits', 'limits', 'Limits'],
    ['danger', 'advance', 'Advance'],
  ] as const) {
    test(`/desk/agent?tab=${tab} lands on /desk/${path}, also after a reload`, async ({ page }) => {
      await openAgentPage(page, `agent?tab=${tab}`, title);
      await expect(page).toHaveURL(new RegExp(`/desk/${path}$`));
      await expectAgentDestination(page, title);
      await page.reload();
      await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/desk/${path}$`));
    });

    test(`a member opening ?tab=${tab} gets the no-access page`, async ({ page }) => {
      await seedProjectSpace(page, { role: 'member' });
      await page.goto(`${deskPage}/agent?tab=${tab}`);
      await expect(page.getByRole('heading', { name: "You don't have access" })).toBeVisible();
      await expect(page.getByRole('heading', { level: 1, name: title })).toHaveCount(0);
    });
  }

  for (const from of ['paused', 'timed_out']) {
    test(`a legacy Limits link keeps run and from=${from}`, async ({ page }) => {
      await openAgentPage(page, `agent?tab=limits&run=424&from=${from}`, 'Limits');
      await expect(page).toHaveURL(new RegExp(`/desk/limits\\?run=424&from=${from}$`));
      await expect(page.getByRole('link', { name: 'Back to the run' })).toHaveAttribute(
        'href',
        `${projectBase}/runs/424`,
      );
    });
  }
});

test.describe('BR-57: unknown destination and Danger zone', () => {
  test('TC-57.1: an unknown tab shows Connections', async ({ page }) => {
    await openAgentPage(page, 'agent?tab=nonsense', 'Connections');
    await expect(page).toHaveURL(/\/desk\/connections(\?|$)/);
    await expect(connectionsHeading(page)).toBeVisible();
  });

  test('TC-57.2: a project admin sees two destinations and no Danger zone, and /desk/advance shows Connections', async ({
    page,
  }) => {
    await seedProjectSpace(page, { role: 'projectAdmin' });
    await openAgentPage(page);
    for (const name of ['Connections', 'Sources', 'Limits']) {
      await expect(await agentLink(page, name)).toBeVisible();
    }
    await expect(projectNav(page).getByRole('link', { name: 'Advance', exact: true })).toHaveCount(0);
    await expect(projectNav(page).getByRole('link', { name: 'Agents', exact: true })).toHaveCount(0);
    expect(new URL(page.url()).pathname).toMatch(/\/desk\/sources$/);

    await openAgentPage(page, 'advance', 'Connections');
    for (const name of ['Connections', 'Sources', 'Limits']) {
      await expect(await agentLink(page, name)).toBeVisible();
    }
    await expect(projectNav(page).getByRole('link', { name: 'Advance', exact: true })).toHaveCount(0);
    await expect(connectionsHeading(page)).toBeVisible();
    await expect(deleteProject(page)).toHaveCount(0);
  });

  test('TC-57.3: an owner deletes the project from the Danger zone destination', async ({ page }) => {
    await openAgentPage(page);
    await openAgentDestination(page, 'Advance');
    await deleteProject(page).click();
    const dialog = page.getByRole('dialog', { name: 'Delete project' });
    await dialog.getByRole('button', { name: 'Delete project' }).click();
    await expect(page).toHaveURL(new RegExp(`/o/${ORG}/projects$`));
    // The delete worked: the project is gone from the list.
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByText('invoicer-api')).toHaveCount(0);
  });
});

test.describe('BR-58: changing destination drops the pane', () => {
  test('TC-58.1: a typed token is dropped with the pane and shows nowhere', async ({ page }) => {
    const canary = 'sk-fake-canary-0058';
    const sent: string[] = [];
    page.on('request', (req) => {
      sent.push(`${req.url()} ${req.postData() ?? ''}`);
    });
    await openConnections(page);
    await pickAgentPlugin(page);
    const pane = page.getByRole('complementary');
    await pane.getByRole('textbox', { name: 'Subscription token' }).fill(canary);

    await openAgentDestination(page, 'Limits');
    await openConnections(page);
    await expect(page.getByRole('complementary')).toHaveCount(0);

    await pickAgentPlugin(page);
    const again = page.getByRole('complementary');
    await expect(again.getByRole('textbox', { name: 'Subscription token' })).toHaveValue('');
    expect(await page.evaluate(() => document.body.innerText)).not.toContain(canary);
    expect(await page.content()).not.toContain(canary);
    expect(sent.filter((line) => line.includes(canary))).toEqual([]);
  });

  test('TC-58.2: changing destination with the Edit pane open clears agent from the address', async ({ page }) => {
    await openConnections(page);
    await page.getByRole('button', { name: 'Edit Claude', exact: true }).click();
    await expect(page).toHaveURL(/[?&]edit=/);
    await expect(page.getByRole('complementary', { name: 'Edit agent' })).toBeVisible();
    await openAgentDestination(page, 'Limits');
    await expect(page).toHaveURL(/\/desk\/limits$/);
    await expect(page).not.toHaveURL(/edit=/);
  });

  test('TC-58.4: an unsaved Limits edit is dropped on the way back; saved values stay', async ({ page }) => {
    await openAgentPage(page, 'limits', 'Limits');
    await editLive(page).click();
    await expect(idleField(page)).toHaveValue('5');
    await idleField(page).fill('9');
    await page.getByRole('button', { name: 'Save limits' }).click();
    await expect(page.getByText('Limits saved')).toBeVisible();
    await editLive(page).click();
    await idleField(page).fill('7');
    await (await agentLink(page, 'Sources')).click();
    await page.getByRole('button', { name: 'Discard' }).click();
    await openAgentDestination(page, 'Limits');
    await editLive(page).click();
    await expect(idleField(page)).toHaveValue('9');
  });
});

test.describe('BR-59: per-destination errors', () => {
  test('TC-59.1: a 500 on the agent list shows its own error with Retry; the other destinations load', async ({
    page,
  }) => {
    await seedAgents(page, 'listError');
    await openConnections(page);
    const list = page.getByRole('region', { name: 'Connectors list' });
    await expect(list.getByText('Agents could not be loaded.')).toBeVisible({ timeout: 15_000 });
    await expect(list.getByRole('button', { name: 'Retry' })).toBeVisible();
    await openAgentDestination(page, 'Sources');
    await expect(boardBlock(page)).toBeVisible();
    await openAgentDestination(page, 'Limits');
    await expect(limitsField(page)).toBeVisible();
  });

  test('TC-59.3: a refused Limits value shows its message and leaves Connections loading and saving agents', async ({
    page,
  }) => {
    await openAgentPage(page, 'limits', 'Limits');
    await editLive(page).click();
    await idleField(page).fill('20');
    await idleField(page).blur();
    await expect(page.getByText('Enter a time from 30 seconds to 10 minutes.')).toBeVisible();
    await expect(idleField(page)).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByRole('button', { name: 'Save limits' })).toBeDisabled();

    await (await agentLink(page, 'Connections')).click();
    await page.getByRole('button', { name: 'Discard' }).click();
    await expect(connectionsHeading(page)).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: 'Claude' }).first()).toBeVisible();
    await addConnector(page).click();
    const pane = page.getByRole('complementary');
    await pane.getByRole('radio', { name: /^OpenCode/ }).focus();
    await page.keyboard.press('Space');
    await pane.getByLabel('Name').fill('OpenCode - Bare');
    await pane.getByRole('button', { name: 'Save agent' }).click();
    await expect(page.getByText('Agent saved')).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: 'OpenCode - Bare' })).toBeVisible();
  });
});

test.describe('BR-60: links land on the right destination', () => {
  test('TC-60.1: "Open Sources" on Runs, Ignored opens Sources', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'repository-needs-reconnect');
    await page.goto(`${projectBase}/runs?filter=ignored`);
    await page.getByRole('link', { name: 'Open Sources' }).click();
    await expectAgentDestination(page, 'Sources');
    await expect(page).toHaveURL(/\/desk\/sources$/);
  });

  test('TC-60.2: "Open Sources" on the runs page opens Sources', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'webhook-not-ready');
    await page.goto(`${projectBase}/runs`);
    await page.getByRole('link', { name: 'Open Sources' }).click();
    await expectAgentDestination(page, 'Sources');
    await expect(boardBlock(page)).toBeVisible();
  });

  test('TC-60.3: "Switch to polling" in the projects-list row saves Polling and the warning goes (trigger mode TC-11.2)', async ({
    page,
  }) => {
    await page.goto(`/o/${ORG}/projects`);
    const switchTo = page.getByRole('button', { name: 'Switch to polling for docs-site' });
    const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'docs-site', exact: true }) });
    // Both sides of docs-site are silent; each press saves the one side the row names (BR-9: the other keeps its mode).
    await expect(row).toContainText('Board: No webhooks for 2 days');
    await switchTo.click();
    await expect(row).toContainText('Repository: No webhooks for 2 days');
    await switchTo.click();
    await expect(switchTo).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/o/${ORG}/projects$`));
    // Both sides saved Polling (trigger mode TC-11.2): the row reads Polling now.
    await expect(row).toContainText(/Polling every \d+ min/);
  });

  test('TC-60.4: "Change time limit" on a timed-out run opens Limits', async ({ page }) => {
    await page.goto(`${projectBase}/runs/${TRANSCRIPT_TIMED_OUT_RUN}`);
    await page.getByRole('link', { name: 'Change time limit' }).click();
    await expectAgentDestination(page, 'Limits');
    await expect(limitsField(page)).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`/desk/limits\\?run=${TRANSCRIPT_TIMED_OUT_RUN}&from=timed_out$`));
    await expect(page.getByRole('link', { name: 'Back to the run' })).toBeVisible();
  });

  test('TC-60.5: Routing rules has no "Change" link for runs per ticket (#656)', async ({ page }) => {
    await page.goto(`${projectBase}/desk/spawners`);
    await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Edit spawner / }).first()).toBeVisible();
    await expect(page.getByRole('link', { name: 'Change', exact: true })).toHaveCount(0);
  });

  test('TC-60.7: the navigation link, the project Settings link and the checklist item open Connections', async ({
    page,
  }) => {
    await page.goto(`${projectBase}/desk/spawners`);
    await (await agentLink(page, 'Connections')).click();
    await expect(page).toHaveURL(/\/desk\/connections$/);
    await expect(connectionsHeading(page)).toBeVisible();

    // The project's agent link is the "Agent & settings" action in its row menu on the projects list.
    await page.goto(`/o/${ORG}/projects`);
    await page.getByRole('button', { name: /^More for invoicer-api/ }).click();
    await page
      .getByRole('dialog', { name: 'Actions for invoicer-api' })
      .getByRole('link', { name: 'Agent & settings' })
      .click();
    await expect(page).toHaveURL(/\/desk\/connections$/);
    await expect(connectionsHeading(page)).toBeVisible();

    await seedOnboarding(page, 'checklistPartial');
    await page.goto('/o/acme/projects');
    const card = page.getByRole('heading', { level: 2, name: 'Get started' }).locator('..');
    await card
      .getByRole('listitem')
      .filter({ has: page.getByText('Add an agent', { exact: true }) })
      .getByRole('link', { name: 'Start' })
      .click();
    await expect(page).toHaveURL(/\/desk\/connections$/);
    await expect(connectionsHeading(page)).toBeVisible();
  });
});

/*
 * Trigger mode per side (ADR-0106): what the Edit pane of each side offers, from what the project connection and the
 * provider catalog say. The stock mock serves one mode per side, so each case states the answers it needs.
 */
const connectionTab = `${deskPage}/sources`;
const CONNECTION_PATH = '^/api/projects/[^/]+/connection$';
const PROJECT_PATH = '^/api/projects/[^/]+$';
const tabPanel = (page: Page) => page.getByRole('region', { name: 'Sources', exact: true });
type Side = 'Repository' | 'Board';
const sideBlock = (page: Page, side: Side) => page.getByRole('region', { name: `${side} settings`, exact: true });

/** Opens the Edit pane of one side. */
async function editSide(page: Page, side: Side) {
  await sideBlock(page, side)
    .getByRole('button', { name: `Edit ${side.toLowerCase()}` })
    .click();
  const pane = page.getByRole('complementary', { name: `Edit ${side.toLowerCase()}` });
  await expect(pane).toBeVisible();
  return pane;
}

function sideFixture(name: string): ProjectConnectionDto {
  const found: ProjectConnectionDto | undefined = triggerSideFixtures[name];
  if (!found) throw new Error(`no per-side fixture named ${name}`);
  return found;
}

/** A side that cannot carry a hook yet: on Polling, with the reason the webhook is not ready. */
function pollingOnlyBecause(reason: NonNullable<WebhookReadyDto['reason']>): ProjectConnectionDto {
  const base = sideFixture('pollingOnly');
  return { ...base, modes: ['webhook', 'polling'], webhookReady: { ready: false, reason } };
}

/** The provider catalog with a tip and a guide on each provider, `docsUrl` left out for those named in `noGuide`. */
function catalogWithTips(noGuide: string[] = []): ProviderDto[] {
  return providerFixtures.map((p) => ({
    ...p,
    webhookTip: `Tip of ${p.displayName}: allow webhooks in its settings.`,
    docsUrl: noGuide.includes(p.id) ? null : `https://docs.example.test/${p.id}/webhooks`,
  }));
}

/** Merges `fields` into the JSON of the GET answers whose path matches `path`. */
async function mergeIntoAnswer(page: Page, path: string, fields: Record<string, unknown>): Promise<void> {
  await page.addInitScript(
    ([source, extra]) => {
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const response = await original(input, init);
        const req = input instanceof Request ? input : undefined;
        const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
        const url = new URL(req ? req.url : String(input), window.location.href);
        if (method !== 'GET' || !new RegExp(String(source)).test(url.pathname)) return response;
        const body: unknown = await response.clone().json();
        return new Response(JSON.stringify({ ...(body as object), ...(extra as object) }), {
          status: response.status,
          headers: { 'content-type': 'application/json' },
        });
      };
    },
    [path, fields] as const,
  );
}

/** One GitHub connection on both sides, saved on Polling, with the connection read answering `connection`. */
async function openPolling(page: Page, connection: ProjectConnectionDto): Promise<void> {
  await setProjectConnectionsScenario(page, 'same-connection');
  await mergeIntoAnswer(page, PROJECT_PATH, { triggerMode: 'polling', codeTriggerMode: 'polling' });
  await answerJson(page, [{ path: CONNECTION_PATH, body: connection }]);
  await page.goto(connectionTab);
}

test.describe('the closed Board dropdown', () => {
  test('a saved board that the list no longer has is named, not shown as its id (#495)', async ({ page }) => {
    await setProjectConnectionsScenario(page, 'github-and-jira');
    await mergeIntoAnswer(page, PROJECT_PATH, { boardPath: '10007', boardName: 'Invoicer delivery' });
    const other = {
      path: '10001',
      name: 'Another board',
      openTickets: null,
      triggerModes: ['webhook'],
      webhookReason: null,
    };
    await answerJson(page, [{ path: '/boards$', body: [other] }]);
    await page.goto(connectionTab);

    const closed = paneSelect(await editSide(page, 'Board'), 'Board');
    await expect(closed).toContainText('Invoicer delivery');
    await expect(closed).not.toContainText('10007');
  });
});

test.describe('BR-4: Polling only when no hook is possible', () => {
  test('TC-4.2: a side whose webhook is not configured has Webhook off, with the reason and the fix', async ({
    page,
  }) => {
    await openPolling(page, pollingOnlyBecause('not_configured'));

    // One shared connection: each pane says it.
    for (const side of ['Repository', 'Board'] as const) {
      const pane = await editSide(page, side);
      await expectMode(pane, 'Webhook', 'disabled');
      const modes = await openSelect(pane, 'Trigger mode');
      await expect(modes.getByRole('radio', { name: 'Polling', exact: true })).toBeChecked();
      await closeSelect(pane, 'Trigger mode');
      await expect(pane.getByText('Not set up for GitHub yet.')).toBeVisible();
      await expect(pane.getByRole('button', { name: 'Set up webhook' })).toBeVisible();
      await pane.getByRole('button', { name: 'Cancel' }).click();
    }
  });

  test('TC-4.3: a side on a deployment whose app-level delivery is not ready says to ask the operator', async ({
    page,
  }) => {
    await openPolling(page, pollingOnlyBecause('deployment_not_ready'));

    const pane = await editSide(page, 'Board');
    await expectMode(pane, 'Webhook', 'disabled');
    await expect(
      pane.getByText('Webhooks are not set up on this deployment. Ask your operator, or use Polling.'),
    ).toBeVisible();
    await expect(pane.getByRole('button', { name: 'Set up webhook' })).toHaveCount(0);
  });

  test('TC-4.4: a side that can carry a hook offers Webhook and Polling and shows no unavailable line', async ({
    page,
  }) => {
    await answerJson(page, [{ path: CONNECTION_PATH, body: sideFixture('mixed') }]);
    await page.goto(connectionTab);

    const pane = await editSide(page, 'Board');
    await expectMode(pane, 'Webhook', 'enabled');
    await expectMode(pane, 'Polling', 'enabled');
    await expect(pane.getByText(/Webhook is not available for this connection/)).toHaveCount(0);
  });

  test('a plugin that sends no webhooks offers Polling only and says why', async ({ page }) => {
    await answerJson(page, [
      { path: '^/api/providers$', body: providerFixtures.map((p) => ({ ...p, intake: ['polling'] })) },
    ]);
    await openPolling(page, sideFixture('pollingOnly'));

    const pane = await editSide(page, 'Board');
    const modes = await openSelect(pane, 'Trigger mode');
    await expect(modes.getByRole('radio', { name: 'Polling', exact: true })).toBeChecked();
    await expect(modes.getByRole('radio', { name: 'Webhook', exact: true })).toHaveCount(0);
    await closeSelect(pane, 'Trigger mode');
    await expect(
      pane.getByText('Webhook is not available for this connection: GitHub does not send webhooks.'),
    ).toBeVisible();
  });
});

test.describe('BR-9: the plugin tip and the Setup guide link', () => {
  // The repository is on GitHub, the board on Jira.
  async function openOnTwoProviders(page: Page, noGuide: string[] = []): Promise<void> {
    await setProjectConnectionsScenario(page, 'github-and-jira');
    await answerJson(page, [{ path: '^/api/providers$', body: catalogWithTips(noGuide) }]);
    await page.goto(connectionTab);
  }

  test('TC-9.1: each side shows its own provider tip and a Setup guide link that opens in a new tab', async ({
    page,
  }) => {
    await openOnTwoProviders(page);

    for (const [side, provider, id] of [
      ['Repository', 'GitHub', 'github'],
      ['Board', 'Jira', 'jira'],
    ] as const) {
      const pane = await editSide(page, side);
      await expect(pane.getByText(`Tip of ${provider}: allow webhooks in its settings.`)).toBeVisible();
      const link = pane.getByRole('link', { name: 'Setup guide' });
      await expect(link).toHaveAttribute('href', `https://docs.example.test/${id}/webhooks`);
      await expect(link).toHaveAttribute('target', '_blank');
      await expect(link).toHaveAttribute('rel', 'noopener noreferrer');
      await pane.getByRole('button', { name: 'Cancel' }).click();
    }
  });

  test('TC-9.3: a provider with no docsUrl shows its tip and no Setup guide link', async ({ page }) => {
    await openOnTwoProviders(page, ['jira']);

    const pane = await editSide(page, 'Board');
    await expect(pane.getByText('Tip of Jira: allow webhooks in its settings.')).toBeVisible();
    await expect(pane.getByRole('link', { name: 'Setup guide' })).toHaveCount(0);
  });
});

test.describe('the Sources tab: loading and error', () => {
  test('shows a loading state while the provider catalog is read, then both sides', async ({ page }) => {
    await answerRequest(page, { method: 'GET', path: '^/api/providers$', times: 1, hold: true });
    await page.goto(connectionTab);

    await expect(tabPanel(page).getByRole('status', { name: 'Loading the connection' })).toBeVisible();

    await page.evaluate(() => (window as unknown as { __releaseHeldRequest(): void }).__releaseHeldRequest());
    await expect(tabPanel(page).getByRole('status', { name: 'Loading the connection' })).toHaveCount(0);
    await expect(sideBlock(page, 'Repository')).toBeVisible();
    await expect(sideBlock(page, 'Board')).toBeVisible();
  });

  test('shows "Could not load the connection. Try again." with Retry, and Retry brings the sides back', async ({
    page,
  }) => {
    await answerRequest(page, {
      method: 'GET',
      path: '^/api/providers$',
      // The query client retries a failed read, so the first read and its retries all fail.
      times: 4,
      problem: { status: 500, title: 'Internal server error' },
    });
    await page.goto(connectionTab);

    await expect(page.getByText('Could not load the connection. Try again.')).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(sideBlock(page, 'Repository')).toBeVisible();
    await expect(sideBlock(page, 'Board')).toBeVisible();
  });
});
