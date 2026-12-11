import { expect, test, type Page } from '@playwright/test';
import type { ProjectConnectionDto, ProviderDto, WebhookReadyDto } from '@agentdesk/contracts';
import { agentsFixture } from '../../src/mocks/dto/agents';
import { agentListId, ids } from '../../src/mocks/dto/ids';
import { triggerSideFixtures } from '../../src/mocks/dto/projects';
import { providerFixtures } from '../../src/mocks/dto/providers';
import {
  AGENT_DESTINATIONS,
  INVOICER_API,
  NO_CREDENTIAL_RUN,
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
  seedLists,
  seedOnboarding,
  seedProjectSpace,
  seedShell,
} from './mock';

/*
 * Agent & settings destinations (spec 2026-11-24-multi-agent-configs-design.md, BR-55 to BR-60). The four destinations
 * are links in the project sidebar, not a tab strip, and the one showing is chosen by `?tab=`. The mock store reseeds on
 * every page load, so a test opens the page once and moves between destinations by click; only the cases about the
 * address itself open an address.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const agentPage = `/o/${ORG}/p/${INVOICER_API}/desk/agent`;
const projectBase = `/o/${ORG}/p/${INVOICER_API}`;

/** The page heading of the Agents destination; the destinations each title the page (#365). */
const agentsHeading = (page: Page) => page.getByRole('heading', { level: 1, name: 'Agents', exact: true });
const limitsField = (page: Page) => page.getByLabel('Run time limit', { exact: true });
const webhook = (page: Page) =>
  page.getByRole('radiogroup', { name: 'Board trigger mode' }).getByRole('radio', { name: 'Webhook' });
const deleteProject = (page: Page) => page.getByRole('button', { name: 'Delete project' });
const idleField = (page: Page) => page.getByLabel('End idle runs after');

async function openAgentPage(page: Page, search = '', title = 'Agents'): Promise<void> {
  await page.goto(`${agentPage}${search}`);
  // Each destination titles the page (#365): the address with tab=limits opens the page titled Limits.
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
}

test.describe('BR-55: the Project menu destinations', () => {
  test('TC-55.1: opens on Agents with four destinations in the sidebar and only the Agents panel', async ({ page }) => {
    await openAgentPage(page);
    const menu = projectNav(page);
    for (const name of AGENT_DESTINATIONS) await expect(await agentLink(page, name)).toBeVisible();
    await expect(menu.getByRole('list', { name: 'Configure' })).toBeVisible();
    await expect(menu.getByRole('list', { name: 'Danger zone' })).toBeVisible();
    await expect(currentProjectItem(page)).toHaveText('Agents');
    await expect(page.getByRole('tablist', { name: 'Agent and project settings' })).toHaveCount(0);
    await expect(page.getByRole('tabpanel')).toHaveCount(0);
    await expect(agentPanel(page, 'Agents')).toBeVisible();
    await expect(agentsHeading(page)).toBeVisible();
    await expect(limitsField(page)).toHaveCount(0);
    await expect(webhook(page)).toHaveCount(0);
    await expect(deleteProject(page)).toHaveCount(0);
  });

  test('TC-55.2: each destination shows only its own content', async ({ page }) => {
    await openAgentPage(page);
    await openAgentDestination(page, 'Repository and board');
    await expect(currentProjectItem(page)).toHaveText('Repository and board');
    // #365: the supporting copy is the page header's row, above the details, and the panel draws no heading of its own.
    const connectionTitle = page.getByRole('heading', { level: 1, name: 'Repository and board', exact: true });
    await expect(connectionTitle.locator('xpath=ancestor::header[1]')).toContainText(
      'Where commands come from, and where agents write.',
    );
    await expect(page.getByRole('heading', { level: 2, name: 'Repository and board' })).toHaveCount(0);
    await expect(webhook(page)).toBeVisible();
    await expect(agentsHeading(page)).toHaveCount(0);
    await expect(limitsField(page)).toHaveCount(0);

    await openAgentDestination(page, 'Limits');
    await expect(currentProjectItem(page)).toHaveText('Limits');
    await expect(limitsField(page)).toBeVisible();
    await expect(webhook(page)).toHaveCount(0);
    await expect(agentsHeading(page)).toHaveCount(0);

    await openAgentDestination(page, 'Delete project');
    await expect(currentProjectItem(page)).toHaveText('Delete project');
    await expect(deleteProject(page).first()).toBeVisible();
    await expect(limitsField(page)).toHaveCount(0);

    await openAgentDestination(page, 'Agents');
    await expect(currentProjectItem(page)).toHaveText('Agents');
    await expect(agentsHeading(page)).toBeVisible();
    await expect(deleteProject(page)).toHaveCount(0);
  });
});

test.describe('BR-56: destination URLs and keyboard', () => {
  test('TC-56.1: the address shows tab=github, tab=limits, tab=danger and then no tab', async ({ page }) => {
    await openAgentPage(page);
    await openAgentDestination(page, 'Repository and board');
    await expect(page).toHaveURL(/\/desk\/agent\?tab=github$/);
    await openAgentDestination(page, 'Limits');
    await expect(page).toHaveURL(/\/desk\/agent\?tab=limits$/);
    await openAgentDestination(page, 'Delete project');
    await expect(page).toHaveURL(/\/desk\/agent\?tab=danger$/);
    await openAgentDestination(page, 'Agents');
    await expect(page).toHaveURL(/\/desk\/agent$/);
  });

  test('TC-56.2: Back from Limits shows Agents and the address has no tab', async ({ page }) => {
    await openAgentPage(page);
    await openAgentDestination(page, 'Limits');
    await expectAgentDestination(page, 'Limits');
    await page.goBack();
    await expectAgentDestination(page, 'Agents');
    await expect(page).toHaveURL(/\/desk\/agent$/);
  });

  test('TC-56.3: the address with tab=limits opens Limits', async ({ page }) => {
    await openAgentPage(page, '?tab=limits', 'Limits');
    await expectAgentDestination(page, 'Limits');
    await expect(limitsField(page)).toBeVisible();
  });

  test('TC-56.4: Tab and Enter move through the destination links and open one', async ({ page }) => {
    await openAgentPage(page);
    const menu = projectNav(page);
    const agents = menu.getByRole('link', { name: 'Agents', exact: true });
    await agents.focus();
    // The project Connections entry sits between Agents and Repository and board in the menu.
    await page.keyboard.press('Tab');
    await expect(menu.getByRole('link', { name: 'Connections', exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(menu.getByRole('link', { name: 'Repository and board', exact: true })).toBeFocused();
    await page.keyboard.press('Tab');
    const limits = menu.getByRole('link', { name: 'Limits', exact: true });
    await expect(limits).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/desk\/agent\?tab=limits$/);
    await expectAgentDestination(page, 'Limits');
  });
});

test.describe('BR-57: unknown destination and Danger zone', () => {
  test('TC-57.1: an unknown tab shows Agents', async ({ page }) => {
    await openAgentPage(page, '?tab=nonsense');
    await expectAgentDestination(page, 'Agents');
    await expect(agentsHeading(page)).toBeVisible();
  });

  test('TC-57.2: a project admin sees three destinations and no Danger zone, and tab=danger shows Agents', async ({
    page,
  }) => {
    await seedProjectSpace(page, { role: 'projectAdmin' });
    await openAgentPage(page);
    for (const name of ['Agents', 'Repository and board', 'Limits']) {
      await expect(await agentLink(page, name)).toBeVisible();
    }
    await expect(projectNav(page).getByRole('link', { name: 'Delete project', exact: true })).toHaveCount(0);
    expect(new URL(page.url()).search).toBe('');

    await openAgentPage(page, '?tab=danger');
    for (const name of ['Agents', 'Repository and board', 'Limits']) {
      await expect(await agentLink(page, name)).toBeVisible();
    }
    await expect(projectNav(page).getByRole('link', { name: 'Delete project', exact: true })).toHaveCount(0);
    await expectAgentDestination(page, 'Agents');
    await expect(agentsHeading(page)).toBeVisible();
    await expect(deleteProject(page)).toHaveCount(0);
  });

  test('TC-57.3: an owner deletes the project from the Danger zone destination', async ({ page }) => {
    await openAgentPage(page);
    await openAgentDestination(page, 'Delete project');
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
    await openAgentPage(page);
    await page.getByRole('button', { name: 'Add agent' }).click();
    const pane = page.getByRole('complementary', { name: 'Add agent' });
    await pane.getByRole('radio', { name: 'Claude Code' }).click();
    await pane.getByRole('textbox', { name: 'Subscription token' }).fill(canary);

    await openAgentDestination(page, 'Limits');
    await openAgentDestination(page, 'Agents');
    await expect(agentsHeading(page)).toBeVisible();
    await expect(page.getByRole('complementary', { name: 'Add agent' })).toHaveCount(0);

    await page.getByRole('button', { name: 'Add agent' }).click();
    const again = page.getByRole('complementary', { name: 'Add agent' });
    await again.getByRole('radio', { name: 'Claude Code' }).click();
    await expect(again.getByRole('textbox', { name: 'Subscription token' })).toHaveValue('');
    expect(await page.evaluate(() => document.body.innerText)).not.toContain(canary);
    expect(await page.content()).not.toContain(canary);
    expect(sent.filter((line) => line.includes(canary))).toEqual([]);
  });

  test('TC-58.2: changing destination with the Edit pane open clears agent from the address', async ({ page }) => {
    await openAgentPage(page);
    await page.getByRole('button', { name: 'Edit Claude' }).click();
    await expect(page).toHaveURL(/[?&]agent=/);
    await expect(page.getByRole('complementary', { name: 'Edit agent' })).toBeVisible();
    await openAgentDestination(page, 'Limits');
    await expect(page).toHaveURL(/\/desk\/agent\?tab=limits$/);
    await expect(page).not.toHaveURL(/agent=/);
  });

  test('TC-58.3: Limits and back to Agents shows the first page and no page in the address', async ({ page }) => {
    await seedAgents(page, 'manyAgents');
    await openAgentPage(page, '?page=2');
    await expect(page).toHaveURL(/[?&]page=2/);
    await expect(page.getByText('Agent 01', { exact: true })).toHaveCount(0);
    await openAgentDestination(page, 'Limits');
    await openAgentDestination(page, 'Agents');
    await expect(page.getByText('Agent 01', { exact: true })).toBeVisible();
    await expect(page).toHaveURL(/\/desk\/agent$/);
  });

  test('TC-58.4: an unsaved Limits edit is dropped on the way back; saved values stay', async ({ page }) => {
    await openAgentPage(page, '?tab=limits', 'Limits');
    await expect(idleField(page)).toHaveValue('30');
    await idleField(page).fill('90');
    await page.getByRole('button', { name: 'Save limits' }).click();
    await expect(page.getByText('Limits saved')).toBeVisible();
    await idleField(page).fill('45');
    await openAgentDestination(page, 'Agents');
    await openAgentDestination(page, 'Limits');
    await expect(idleField(page)).toHaveValue('90');
  });
});

test.describe('BR-59: per-destination errors', () => {
  test('TC-59.1: a 500 on the agent list shows its own error with Retry; the other destinations load', async ({
    page,
  }) => {
    await seedAgents(page, 'listError');
    await openAgentPage(page);
    const agents = agentPanel(page, 'Agents');
    await expect(agents.getByText('Could not load the agents. Try again.')).toBeVisible();
    await expect(agents.getByRole('button', { name: 'Retry' })).toBeVisible();
    await openAgentDestination(page, 'Repository and board');
    await expect(webhook(page)).toBeVisible();
    await openAgentDestination(page, 'Limits');
    await expect(limitsField(page)).toBeVisible();
  });

  test('TC-59.2: after the 500 the list answers normally; Retry shows the list', async ({ page }) => {
    // The list fails on its first three requests (the load and the query's two automatic retries), then answers as usual.
    await seedLists(page, { fail: [{ route: 'agents.list', times: 3 }] });
    await openAgentPage(page);
    const retry = agentPanel(page, 'Agents').getByRole('button', { name: 'Retry' });
    await expect(retry).toBeVisible();
    await retry.click();
    await expect(retry).toBeHidden();
    await expect(page.getByRole('region', { name: 'Agents list' }).getByRole('listitem').first()).toBeVisible();
  });

  test('TC-59.3: a refused Limits save shows field errors and leaves Agents loading and saving', async ({ page }) => {
    await openAgentPage(page, '?tab=limits', 'Limits');
    await idleField(page).fill('2');
    await page.getByRole('button', { name: 'Save limits' }).click();
    await expect(page.getByText('Idle runs must end after between 5 minutes and 7 days')).toBeVisible();
    await expect(idleField(page)).toHaveAttribute('aria-invalid', 'true');

    await openAgentDestination(page, 'Agents');
    await expect(page.getByRole('listitem').filter({ hasText: 'Claude' }).first()).toBeVisible();
    await page.getByRole('button', { name: 'Add agent' }).click();
    const pane = page.getByRole('complementary', { name: 'Add agent' });
    await pane.getByRole('radio', { name: 'OpenCode' }).click();
    await pane.getByLabel('Name').fill('OpenCode - Bare');
    await pane.getByRole('button', { name: 'Save agent' }).click();
    await expect(page.getByText('Agent saved')).toBeVisible();
    await expect(page.getByRole('listitem').filter({ hasText: 'OpenCode - Bare' })).toBeVisible();
  });
});

test.describe('BR-60: links land on the right destination', () => {
  const docsRuns = `/o/${ORG}/p/${ids.project.docsSite}/runs?filter=ignored`;

  test('TC-60.1: "Connection details" opens Repository and board', async ({ page }) => {
    await page.goto(docsRuns);
    await page.getByRole('link', { name: 'Connection details' }).click();
    await expectAgentDestination(page, 'Repository and board');
    await expect(page).toHaveURL(/\/desk\/agent\?tab=github$/);
  });

  test('TC-60.2: "Switch to polling" on the runs page opens Repository and board', async ({ page }) => {
    await page.goto(docsRuns);
    await page.getByRole('link', { name: 'Switch to polling' }).click();
    await expectAgentDestination(page, 'Repository and board');
    await expect(webhook(page)).toBeVisible();
  });

  test('TC-60.3: "Switch to polling" in the projects-list row saves Polling and the warning goes (trigger mode TC-11.2)', async ({
    page,
  }) => {
    await page.goto(`/o/${ORG}/projects`);
    const switchTo = page.getByRole('button', { name: 'Switch to polling for docs-site' });
    await switchTo.click();
    await expect(switchTo).toHaveCount(0);
    await expect(page).toHaveURL(new RegExp(`/o/${ORG}/projects$`));
    // The side saved Polling (trigger mode TC-11.2): its row reads Polling now.
    const row = page.getByRole('row').filter({ has: page.getByRole('link', { name: 'docs-site', exact: true }) });
    await expect(row).toContainText(/Polling every \d+ min/);
  });

  test('TC-60.4: "Change time limit" on a timed-out run opens Limits', async ({ page }) => {
    await page.goto(`${projectBase}/runs/${TRANSCRIPT_TIMED_OUT_RUN}`);
    await page.getByRole('link', { name: 'Change time limit' }).click();
    await expectAgentDestination(page, 'Limits');
    await expect(limitsField(page)).toBeVisible();
  });

  test('TC-60.5: "Change" for runs per ticket on Routing rules opens Limits', async ({ page }) => {
    await page.goto(`${projectBase}/desk/rules`);
    await page.getByRole('link', { name: 'Change', exact: true }).click();
    await expectAgentDestination(page, 'Limits');
    await expect(page.getByLabel('Runs per ticket')).toBeVisible();
  });

  test('TC-60.6: "Replace credential" on a run that failed for a missing credential opens that agent on Agents', async ({
    page,
  }) => {
    // The run's agent is the first of the seven-agent list, so seed that list (the default mock project has one agent).
    await seedAgents(page, 'perAgentModels');
    await page.goto(`${projectBase}/runs/${NO_CREDENTIAL_RUN}`);
    await page.getByRole('link', { name: 'Replace credential' }).click();
    await expectAgentDestination(page, 'Agents');
    // The run's agent (the mock's agent 1) opens in the pane: its id is the `agent` param, its name fills the Name field.
    const runAgent = agentsFixture.find((a) => a.id === agentListId(1));
    if (!runAgent) throw new Error('the run agent is missing from the agents fixture');
    await expect(page).toHaveURL(new RegExp(`[?&]agent=${runAgent.id}(&|$)`));
    const pane = page.getByRole('complementary', { name: 'Edit agent' });
    await expect(pane).toBeVisible();
    await expect(pane.getByRole('textbox', { name: 'Name', exact: true })).toHaveValue(runAgent.name);
  });

  test('TC-60.7: the navigation link, the project Settings link and the checklist item open Agents', async ({
    page,
  }) => {
    await page.goto(`${projectBase}/desk/rules`);
    await openAgentDestination(page, 'Agents');
    await expect(page).toHaveURL(/\/desk\/agent$/);

    // The project's agent link is the "Agent & settings" action in its row menu on the projects list.
    await page.goto(`/o/${ORG}/projects`);
    await page.getByRole('button', { name: /^More for invoicer-api/ }).click();
    await page
      .getByRole('dialog', { name: 'Actions for invoicer-api' })
      .getByRole('link', { name: 'Agent & settings' })
      .click();
    await expectAgentDestination(page, 'Agents');

    await seedOnboarding(page, 'checklistPartial');
    await page.goto('/o/acme/projects');
    const card = page.getByRole('heading', { level: 2, name: 'Get started' }).locator('..');
    await card
      .getByRole('listitem')
      .filter({ has: page.getByText('Add an agent', { exact: true }) })
      .getByRole('link', { name: 'Start' })
      .click();
    await expectAgentDestination(page, 'Agents');
  });
});

/*
 * Trigger mode per side (spec 2026-12-07-trigger-mode-per-side-design.md): what the Repository and board tab offers per
 * side, from what the project connection and the provider catalog say. The stock mock serves one mode per side, so each
 * case states the answers it needs.
 */
const connectionTab = `${agentPage}?tab=github`;
const CONNECTION_PATH = '^/api/projects/[^/]+/connection$';
const PROJECT_PATH = '^/api/projects/[^/]+$';
const sideGroup = (page: Page, name: 'Repository trigger mode' | 'Board trigger mode') =>
  page.getByRole('region', { name: 'Repository and board' }).getByRole('radiogroup', { name });
const tabPanel = (page: Page) => page.getByRole('region', { name: 'Repository and board' });

function sideFixture(name: string): ProjectConnectionDto {
  const found: ProjectConnectionDto | undefined = triggerSideFixtures[name];
  if (!found) throw new Error(`no per-side fixture named ${name}`);
  return found;
}

/** A side that cannot carry a hook: Polling only, with the reason the webhook is not ready. */
function pollingOnlyBecause(reason: NonNullable<WebhookReadyDto['reason']>): ProjectConnectionDto {
  const base = sideFixture('pollingOnly');
  return { ...base, webhookReady: { ready: false, reason } };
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

test.describe('BR-4: Polling only when no hook is possible', () => {
  test('TC-4.2: a side whose webhook is not configured shows Polling as text with the reason and the fix', async ({
    page,
  }) => {
    await answerJson(page, [{ path: CONNECTION_PATH, body: pollingOnlyBecause('not_configured') }]);
    await page.goto(connectionTab);

    // One shared connection: each section says it.
    await expect(tabPanel(page).getByText('Polling', { exact: true })).toHaveCount(2);
    await expect(tabPanel(page).getByRole('radio', { name: 'Webhook' })).toHaveCount(0);
    await expect(
      tabPanel(page).getByText(
        'Webhook is not available for this connection: the webhook is not configured for this connection.',
      ),
    ).toHaveCount(2);
    await expect(tabPanel(page).getByText('Configure it from the connection menu, or use Polling.')).toHaveCount(2);
  });

  test('TC-4.3: a side on a deployment whose app-level delivery is not ready is Polling only and says to ask the operator', async ({
    page,
  }) => {
    await answerJson(page, [{ path: CONNECTION_PATH, body: pollingOnlyBecause('deployment_not_ready') }]);
    await page.goto(connectionTab);

    await expect(tabPanel(page).getByRole('radio', { name: 'Webhook' })).toHaveCount(0);
    await expect(
      tabPanel(page).getByText(
        'Webhook is not available for this connection: webhooks are not set up on this deployment.',
      ),
    ).toHaveCount(2);
    await expect(tabPanel(page).getByText('Ask your operator to set them up, or use Polling.')).toHaveCount(2);
  });

  test('TC-4.4: a side that can carry a hook offers Webhook and Polling and shows no unavailable line', async ({
    page,
  }) => {
    await answerJson(page, [{ path: CONNECTION_PATH, body: sideFixture('mixed') }]);
    await page.goto(connectionTab);

    const board = sideGroup(page, 'Board trigger mode');
    await expect(board.getByRole('radio', { name: 'Webhook' })).toBeVisible();
    await expect(board.getByRole('radio', { name: 'Polling' })).toBeVisible();
    await expect(tabPanel(page).getByText(/Webhook is not available for this connection/)).toHaveCount(0);
  });
});

test.describe('BR-9: the plugin tip and the Setup guide link', () => {
  // A mixed project on two providers: the repository on GitHub, the board on Jira.
  async function openMixedOnTwoProviders(page: Page, noGuide: string[] = []): Promise<void> {
    await seedShell(page, 'webhookMixed');
    await mergeIntoAnswer(page, PROJECT_PATH, { boardProvider: 'jira' });
    await answerJson(page, [
      { path: '^/api/providers$', body: catalogWithTips(noGuide) },
      { path: CONNECTION_PATH, body: sideFixture('mixed') },
    ]);
    await page.goto(connectionTab);
    await expect(sideGroup(page, 'Board trigger mode')).toBeVisible();
  }

  test('TC-9.1: each side shows its own provider tip and a Setup guide link that opens in a new tab', async ({
    page,
  }) => {
    await openMixedOnTwoProviders(page);

    // Each tip and link sits in its own side's section: GitHub on the Repository, Jira on the Board.
    const sectionOf = (name: 'Repository' | 'Board') =>
      tabPanel(page)
        .locator('section')
        .filter({ has: page.getByRole('heading', { name, level: 2, exact: true }) })
        .last();
    for (const [side, provider, id] of [
      ['Repository', 'GitHub', 'github'],
      ['Board', 'Jira', 'jira'],
    ] as const) {
      const section = sectionOf(side);
      await expect(section.getByText(`Tip of ${provider}: allow webhooks in its settings.`)).toHaveCount(0);
      await section.getByRole('button', { name: 'About trigger modes' }).hover();
      await expect(section.getByText(`Tip of ${provider}: allow webhooks in its settings.`)).toBeVisible();
      const link = section.locator(`a[href="https://docs.example.test/${id}/webhooks"]`);
      await expect(link).toHaveText('Setup guide');
      await expect(link).toHaveAttribute('target', '_blank');
      await expect(link).toHaveAttribute('rel', 'noopener noreferrer');

      // The pointer can travel from the (i) onto the link without the card closing on the way.
      const box = await link.boundingBox();
      if (!box) throw new Error('the Setup guide link has no box');
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 40 });
      await expect(link).toBeVisible();
      await page.mouse.move(0, 0);
      await expect(link).toHaveCount(0);
    }
  });

  test('TC-9.3: a provider with no docsUrl shows its tip and no Setup guide link', async ({ page }) => {
    await openMixedOnTwoProviders(page, ['jira']);
    const tips = tabPanel(page).getByRole('button', { name: 'About trigger modes' });

    // The Board (Jira) card has the tip and no link; the Repository (GitHub) card still has its link.
    await tips.last().hover();
    await expect(page.getByText('Tip of Jira: allow webhooks in its settings.')).toBeVisible();
    await expect(page.getByRole('link', { name: 'Setup guide' })).toHaveCount(0);
    await tips.first().hover();
    await expect(page.locator('a[href="https://docs.example.test/github/webhooks"]')).toHaveCount(1);
  });

  test('TC-9.4: keyboard focus on the (i) opens the card, Tab reaches Setup guide, and the card stays while the mouse is away', async ({
    page,
  }) => {
    await openMixedOnTwoProviders(page);
    const tipText = 'Tip of GitHub: allow webhooks in its settings.';
    await tabPanel(page).getByRole('button', { name: 'About trigger modes' }).first().focus();
    await expect(tabPanel(page).getByText(tipText)).toBeVisible();

    await page.keyboard.press('Tab');
    const link = page.locator('a[href="https://docs.example.test/github/webhooks"]');
    await expect(link).toBeFocused();

    // The pointer enters and leaves the card while focus is inside it: the card (and the focused link) stays.
    await link.hover();
    await page.mouse.move(0, 0);
    await page.waitForTimeout(500);
    await expect(link).toBeVisible();
    await expect(link).toBeFocused();
  });

  test('TC-9.5: Escape closes a card that hover opened', async ({ page }) => {
    await openMixedOnTwoProviders(page);
    const tipText = 'Tip of GitHub: allow webhooks in its settings.';
    await tabPanel(page).getByRole('button', { name: 'About trigger modes' }).first().hover();
    await expect(tabPanel(page).getByText(tipText)).toBeVisible();

    await page.keyboard.press('Escape');
    await expect(tabPanel(page).getByText(tipText)).toHaveCount(0);
  });

  test('TC-9.6: Escape from the Setup guide link closes the card and returns focus to the (i)', async ({ page }) => {
    await openMixedOnTwoProviders(page);
    const tipText = 'Tip of GitHub: allow webhooks in its settings.';
    const info = tabPanel(page).getByRole('button', { name: 'About trigger modes' }).first();
    await info.focus();
    await page.keyboard.press('Tab');
    await expect(page.locator('a[href="https://docs.example.test/github/webhooks"]')).toBeFocused();

    await page.keyboard.press('Escape');

    await expect(tabPanel(page).getByText(tipText)).toHaveCount(0);
    await expect(info).toBeFocused();
  });
});

test.describe('the Repository and board tab: loading and error', () => {
  test('shows a loading state for each side while the provider catalog is read, then the sides', async ({ page }) => {
    await answerRequest(page, { method: 'GET', path: '^/api/providers$', times: 1, hold: true });
    await page.goto(connectionTab);

    await expect(page.getByLabel('Loading the repository connection')).toBeVisible();
    await expect(page.getByLabel('Loading the board connection')).toBeVisible();

    await page.evaluate(() => (window as unknown as { __releaseHeldRequest(): void }).__releaseHeldRequest());
    await expect(page.getByLabel('Loading the board connection')).toHaveCount(0);
    await expect(tabPanel(page).getByText('Trigger mode', { exact: true })).toHaveCount(2);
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
    await expect(tabPanel(page).getByText('Trigger mode', { exact: true })).toHaveCount(2);
  });
});
