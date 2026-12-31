import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from '@playwright/test';
import { z } from 'zod';
import { AuditEntryDto, PlatformAuditEntryDto, RunListResponse, type PluginSettingDto } from '@agentdesk/contracts';
import {
  addFakeTicket,
  API,
  asPlatformAdmin,
  cancelRun,
  commentOn,
  commentOnNewTicket,
  connectFake,
  connectorsList,
  createAgent,
  inviteAndSignIn,
  FAKE_STATE_DIR,
  listConnections,
  listPlugins,
  newPluginOrg,
  ok,
  openAddConnector,
  openAgent,
  openConnections,
  platformAdminContext,
  platformAuditFor,
  platformOrgIdBySlug,
  podLogLines,
  readAgent,
  restorePlatformPlugins,
  ruleWithAgent,
  runHeader,
  runOf,
  saveCredential,
  setOrgPlugin,
  setPlatformPlugin,
  signInAndCreateProject,
  touchPodFile,
  transcriptOf,
  waitForStatus,
} from './helpers';

// BR-7, BR-8 (env default), BR-15 to BR-18, BR-20 to BR-22 of the plugin management spec: runs, audit and refused writes
// on the real stack. Serial: it changes platform-wide settings and puts them back in afterAll. Every case that needs an
// org uses a fresh one. The BR-7 and BR-8 cases run only on a stack started with PLUGINS_DEFAULT_ENABLED=false and
// E2E_PLUGIN_DEFAULT_OFF=1 (they are skipped, and so not run, anywhere else). Also BR-17 of spec
// 2026-12-30-tier1-agent-plugins: the Gemini CLI plugin switched off (TC-17.1 to TC-17.4).

test.describe.configure({ mode: 'serial', timeout: 240_000 });

const DEFAULT_OFF = process.env['E2E_PLUGIN_DEFAULT_OFF'] === '1';
const CLAUDE = 'Claude Code';
const CODEX = 'OpenAI Codex';
const PLATFORM_PLUGINS = '/platform/plugins';
const PLATFORM_AUDIT = '/platform/audit';

const runUrl = (handle: string, projectId: string, number: number): string =>
  `/o/${handle}/p/${projectId}/runs/${number}`;
const runsUrl = (handle: string, projectId: string): string => `/o/${handle}/p/${projectId}/runs`;
const orgPluginsPath = (handle: string): string => `/o/${handle}/settings/plugins`;
const orgAuditPath = (handle: string): string => `/o/${handle}/settings/audit`;
const connectionsUrl = (handle: string, projectId: string): string => `/o/${handle}/p/${projectId}/desk/connections`;

const heading = (page: Page): Locator => page.getByRole('heading', { name: 'Plugins', level: 1 });
const rowOf = (page: Page, name: string): Locator =>
  page.getByRole('row').filter({ has: page.getByText(name, { exact: true }) });
const switchOf = (page: Page, name: string): Locator => page.getByRole('switch', { name: `Enable ${name}` });
/** Audit rows (platform and org pages) whose sentence is a plugin toggle, newest first. */
const pluginAuditRows = (page: Page): Locator =>
  page.locator('tbody tr').filter({ hasText: /\b(enabled|disabled) the plugin\b/ });

const Problem = z.object({ type: z.string().optional(), title: z.string().optional(), detail: z.string().optional() });
const FailureRun = z.object({ failureCode: z.string().nullable(), failureReason: z.string().nullable() });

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
    // A stack that tests the env default has no saved settings: writing them back would end the default.
    if (!DEFAULT_OFF) await restorePlatformPlugins(pa, before);
  } finally {
    await pa.dispose();
  }
});

async function openPlatformPage(page: Page): Promise<void> {
  await page.goto(PLATFORM_PLUGINS);
  await expect(heading(page)).toBeVisible();
}

/** A fresh org with its wizard project and Claude agent (credential set), and the org id. */
async function newRunProject(page: Page): Promise<{ handle: string; projectId: string; orgId: string }> {
  const { handle, projectId } = await signInAndCreateProject(page);
  return { handle, projectId, orgId: await platformOrgIdBySlug(pa, handle) };
}

async function cancelQuietly(page: Page, runId: string): Promise<void> {
  await cancelRun(page, runId).catch(() => undefined);
}

/** The run ended failed with the plugin_disabled reason, never started: on the API, the run page and the runs list. */
async function expectPluginDisabledFailure(
  page: Page,
  handle: string,
  projectId: string,
  runId: string,
): Promise<void> {
  await waitForStatus(page, runId, 'failed', 90_000);
  const run = await runOf(page, runId);
  const failure = FailureRun.parse(run);
  expect(failure.failureCode).toBe('plugin_disabled');
  expect(failure.failureReason ?? '', 'the reason says a plugin is disabled').toMatch(/disabled/i);
  expect(run.startedAt, 'the run never started').toBeNull();
  expect(await podLogLines(runId), 'no pod started for the run').toEqual([]);
  expect(existsSync(`${FAKE_STATE_DIR}/kube/run-${runId}`), 'no Job directory for the run').toBe(false);

  await page.goto(runUrl(handle, projectId, run.number));
  await expect(runHeader(page).getByText('Failed', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(failure.failureReason ?? '', { exact: false }).first()).toBeVisible();

  await page.goto(runsUrl(handle, projectId));
  await expect(page.getByText('Failed').first()).toBeVisible({ timeout: 30_000 });
}

// ---- BR-7, BR-8: the operator's env default (gated stack) ----

test.describe('BR-7, BR-8: the env default', () => {
  test.skip(!DEFAULT_OFF, 'needs a stack with PLUGINS_DEFAULT_ENABLED=false and E2E_PLUGIN_DEFAULT_OFF=1');

  test('TC-7.1: with the env switch off and no setting saved, the platform page shows every plugin Disabled, default and the org page lists none', async ({
    browser,
  }) => {
    const installed = await listPlugins(pa, { type: 'platform' });
    expect(installed.length).toBeGreaterThan(0);
    expect(installed.every((p) => !p.enabled && !p.explicit)).toBe(true);

    const platformContext = await platformAdminContext(browser);
    const org = await newPluginOrg(browser, pa);
    try {
      const platform = await platformContext.newPage();
      await openPlatformPage(platform);
      for (const plugin of installed) {
        await expect(rowOf(platform, plugin.displayName)).toContainText('Disabled, default');
      }

      await org.page.goto(orgPluginsPath(org.handle));
      await expect(heading(org.page)).toBeVisible();
      for (const plugin of installed) {
        await expect(org.page.getByText(plugin.displayName, { exact: true })).toHaveCount(0);
      }
      await expect(org.page.getByRole('switch')).toHaveCount(0);
    } finally {
      await org.close();
      await platformContext.close();
    }
  });

  test('TC-8.1: enabling Claude at the platform shows Enabled without the default marker and lists it for the org; the others stay Disabled, default', async ({
    browser,
  }) => {
    const platformContext = await platformAdminContext(browser);
    const org = await newPluginOrg(browser, pa);
    try {
      const platform = await platformContext.newPage();
      await openPlatformPage(platform);
      await switchOf(platform, CLAUDE).click();
      await expect(rowOf(platform, CLAUDE)).toContainText('Enabled');

      await platform.reload();
      await expect(heading(platform)).toBeVisible();
      await expect(rowOf(platform, CLAUDE)).toContainText('Enabled');
      await expect(rowOf(platform, CLAUDE)).not.toContainText('default');
      await expect(rowOf(platform, CODEX)).toContainText('Disabled, default');

      await org.page.goto(orgPluginsPath(org.handle));
      await expect(heading(org.page)).toBeVisible();
      await expect(rowOf(org.page, CLAUDE)).toBeVisible();
      await expect(org.page.getByText(CODEX, { exact: true })).toHaveCount(0);
    } finally {
      await org.close();
      await platformContext.close();
    }
  });
});

test.describe('plugin enforcement on runs, audit and writes', () => {
  test.beforeEach(async () => {
    for (const id of ['claude', 'codex', 'fake', 'gemini-cli']) await setPlatformPlugin(pa, id, true);
  });

  // ---- BR-15: a new run on a disabled agent plugin ----

  test.describe('BR-15: a new run on a disabled agent plugin', () => {
    test('TC-15.1: with Claude disabled at the platform, a manual start creates a run that ends Failed with the plugin-disabled reason', async ({
      page,
    }) => {
      const { handle, projectId } = await newRunProject(page);
      await setPlatformPlugin(pa, 'claude', false);

      const runId = await commentOnNewTicket(page, handle, projectId, '/code-review');
      await expectPluginDisabledFailure(page, handle, projectId, runId);
    });

    test('TC-15.2: with Claude Enabled at the platform and disabled only at the org, a manual start ends Failed with the same reason', async ({
      page,
    }) => {
      const { handle, projectId, orgId } = await newRunProject(page);
      await setOrgPlugin(page.request, orgId, 'claude', false);

      const runId = await commentOnNewTicket(page, handle, projectId, '/code-review');
      await expectPluginDisabledFailure(page, handle, projectId, runId);
    });

    test('TC-15.3: with Claude Enabled at both levels, a manual start runs and does not fail with a disabled-plugin reason', async ({
      page,
    }) => {
      const { handle, projectId } = await newRunProject(page);

      const runId = await commentOnNewTicket(page, handle, projectId, '/code-review');
      try {
        await waitForStatus(page, runId, 'idle', 90_000);
        const failure = FailureRun.parse(await runOf(page, runId));
        expect(failure.failureCode).toBeNull();
        expect(failure.failureReason).toBeNull();
      } finally {
        await cancelQuietly(page, runId);
      }
    });
  });

  // ---- BR-16, BR-17: runs already going or already known keep working ----

  test.describe('BR-16, BR-17: a disable does not stop runs that exist', () => {
    test('TC-16.1: a run in progress when Claude is disabled at the platform ends in its normal state, not Failed', async ({
      page,
    }) => {
      const { handle, projectId } = await newRunProject(page);
      const ticketNumber = await addFakeTicket(page, 'pr');
      // The pod is up but holds before the session starts, so the run is live when the plugin is disabled.
      const runId =
        (await commentOn(page, projectId, ticketNumber, '/code-review --fake-hold-start', handle)).runId ?? '';
      expect(runId, 'the run starts').not.toBe('');
      try {
        await expect
          .poll(() => existsSync(`${FAKE_STATE_DIR}/kube/run-${runId}/started`), { timeout: 60_000 })
          .toBe(true);
        await expect
          .poll(async () => (await runOf(page, runId)).status, { timeout: 30_000 })
          .toMatch(/^(starting|running)$/);

        await setPlatformPlugin(pa, 'claude', false);
        await touchPodFile(runId, 'release-start');

        await waitForStatus(page, runId, 'idle', 90_000);
        const failure = FailureRun.parse(await runOf(page, runId));
        expect(failure.failureCode).toBeNull();
        expect(failure.failureReason).toBeNull();
      } finally {
        await cancelQuietly(page, runId);
      }
    });

    test('TC-17.1: a paused run resumes after Claude is disabled at the platform', async ({ page }) => {
      const { handle, projectId } = await newRunProject(page);
      const runId = await commentOnNewTicket(page, handle, projectId, '/code-review');
      try {
        await waitForStatus(page, runId, 'idle', 90_000);
        await ok(await page.request.post(`/api/runs/${runId}/stop`), 202, 'stop');
        await waitForStatus(page, runId, 'paused', 90_000);

        await setPlatformPlugin(pa, 'claude', false);

        const run = await runOf(page, runId);
        await page.goto(runUrl(handle, projectId, run.number));
        await expect(runHeader(page).getByText('Paused', { exact: true })).toBeVisible({ timeout: 15_000 });
        await page.getByRole('button', { name: 'Resume' }).click();

        await waitForStatus(page, runId, 'idle', 120_000);
        const failure = FailureRun.parse(await runOf(page, runId));
        expect(failure.failureCode).toBeNull();
      } finally {
        await cancelQuietly(page, runId);
      }
    });

    test('TC-17.2: a finished run reopens after Claude is disabled at the org', async ({ page }) => {
      const { handle, projectId, orgId } = await newRunProject(page);
      const runId = await commentOnNewTicket(page, handle, projectId, '/code-review --fake-done');
      await waitForStatus(page, runId, 'done', 90_000);
      await ok(await page.request.post(`/api/runs/${runId}/finish`), 202, 'finish');
      await waitForStatus(page, runId, 'succeeded', 90_000);

      await setOrgPlugin(page.request, orgId, 'claude', false);

      // Reopen through the run page's own control, with the plugin already disabled.
      const run = await runOf(page, runId);
      await page.goto(runUrl(handle, projectId, run.number));
      const reopen = page.getByRole('button', { name: 'Reopen session' });
      await expect(reopen).toBeEnabled({ timeout: 30_000 });
      await reopen.click();

      // The run is live again: the session is open, Close session is offered and the API says it was reopened.
      await expect(runHeader(page).getByText('Succeeded · Session open', { exact: true })).toBeVisible({
        timeout: 120_000,
      });
      const close = runHeader(page).getByRole('button', { name: 'Close session' });
      await expect(close).toBeEnabled({ timeout: 60_000 });
      expect((await runOf(page, runId)).reopenedAt).not.toBeNull();

      await close.click();
      await expect(runHeader(page).getByText('Succeeded', { exact: true })).toBeVisible({ timeout: 90_000 });
    });
  });

  // ---- BR-18, BR-21: what a disabled plugin leaves readable, and what a re-enable gives back ----

  test.describe('BR-18, BR-21: readable while disabled, working again when re-enabled', () => {
    test('TC-18.3: a finished run, its transcript and usage still open after Claude is disabled, and the agent row reads Unavailable', async ({
      page,
    }) => {
      const { handle, projectId } = await newRunProject(page);
      const runId = await commentOnNewTicket(page, handle, projectId, '/code-review --fake-usage --fake-done');
      await waitForStatus(page, runId, 'done', 90_000);
      await ok(await page.request.post(`/api/runs/${runId}/finish`), 202, 'finish');
      await waitForStatus(page, runId, 'succeeded', 90_000);

      await setPlatformPlugin(pa, 'claude', false);

      const run = await runOf(page, runId);
      expect(run.usage?.totalTokens ?? 0).toBeGreaterThan(0);
      expect((await transcriptOf(page, runId)).length).toBeGreaterThan(0);
      await page.goto(runUrl(handle, projectId, run.number));
      await expect(runHeader(page).getByText('Succeeded', { exact: false }).first()).toBeVisible({ timeout: 30_000 });

      // The transcript view shows the saved conversation.
      const transcript = page.getByRole('region', { name: 'Transcript' });
      await expect(transcript.getByRole('tab', { name: /^Transcript/, selected: true })).toBeVisible({
        timeout: 30_000,
      });
      await expect(transcript.getByRole('log', { name: 'Transcript of the agent conversation' })).toContainText(
        'Fake agent reply',
        { timeout: 30_000 },
      );
      // The usage view (the run context panel) shows the recorded usage, not the empty note.
      // Found by its title: the section body is a region only while it scrolls.
      const usage = page
        .getByRole('complementary', { name: 'Run context' })
        .locator('section')
        .filter({ has: page.getByText('Usage', { exact: true }) });
      await expect(usage.getByText('Total tokens')).toBeVisible({ timeout: 30_000 });
      await expect(page.getByText('No usage data for this run.')).toHaveCount(0);

      await openAgent(page, handle, projectId);
      await expect(connectorsList(page).getByText('Unavailable', { exact: true }).first()).toBeVisible();
    });

    test('TC-21.1: after Claude is enabled again, its Unavailable agent works with the saved credential and a run starts', async ({
      page,
    }) => {
      const { handle, projectId } = await newRunProject(page);
      const agent = await readAgent(page, projectId);
      expect(agent.credential.set).toBe(true);

      await setPlatformPlugin(pa, 'claude', false);
      await openAgent(page, handle, projectId);
      await expect(connectorsList(page).getByText('Unavailable', { exact: true }).first()).toBeVisible();

      await setPlatformPlugin(pa, 'claude', true);
      await openAgent(page, handle, projectId);
      await expect(connectorsList(page).getByText(agent.name, { exact: true }).first()).toBeVisible();
      await expect(connectorsList(page).getByText('Unavailable', { exact: true })).toHaveCount(0);
      const after = await readAgent(page, projectId);
      expect(after.id).toBe(agent.id);
      expect(after.credential.set, 'the saved credential is intact').toBe(true);

      const runId = await commentOnNewTicket(page, handle, projectId, '/code-review');
      try {
        await waitForStatus(page, runId, 'idle', 90_000);
        expect(FailureRun.parse(await runOf(page, runId)).failureCode).toBeNull();
      } finally {
        await cancelQuietly(page, runId);
      }
    });

    test('TC-21.2: a connection on a connector disabled at the org and enabled again is usable with its saved settings', async ({
      page,
    }) => {
      const { handle, projectId, orgId } = await newRunProject(page);
      const connection = (await listConnections(page, projectId)).find((c) => c.provider === 'fake');
      expect(connection, 'the project has its fake connection').toBeTruthy();

      await setOrgPlugin(page.request, orgId, 'fake', false);
      await page.goto(connectionsUrl(handle, projectId));
      await expect(connectorsList(page).getByText('Unavailable', { exact: true }).first()).toBeVisible();

      await setOrgPlugin(page.request, orgId, 'fake', true);
      await page.goto(connectionsUrl(handle, projectId));
      await expect(
        connectorsList(page)
          .getByText(connection?.accountName ?? '', { exact: false })
          .first(),
      ).toBeVisible();
      await expect(connectorsList(page).getByText('Unavailable', { exact: true })).toHaveCount(0);
      await expect(page.getByLabel(/token|secret|private key/i)).toHaveCount(0);

      const again = (await listConnections(page, projectId)).find((c) => c.id === connection?.id);
      expect(again?.accountName).toBe(connection?.accountName);
    });
  });

  // ---- BR-20: writes on a disabled plugin ----

  test.describe('BR-20: create, edit and reconnect on a disabled plugin', () => {
    const expectUnavailable = async (res: Awaited<ReturnType<APIRequestContext['post']>>): Promise<void> => {
      const text = await res.text();
      expect(res.status(), text).toBe(409);
      expect(Problem.parse(JSON.parse(text)).type, text).toMatch(/(^|[:/])plugin_unavailable$/);
    };

    test('TC-20.1: creating a Codex agent while Codex is disabled at the org is refused with 409 plugin_unavailable and nothing is added', async ({
      page,
    }) => {
      const { handle, projectId, orgId } = await newRunProject(page);
      await setOrgPlugin(page.request, orgId, 'codex', false);
      const listBefore = await page.request.get(`/api/projects/${projectId}/agents?pageSize=100`);
      const countBefore = z.object({ total: z.number() }).parse(await ok(listBefore, 200, 'agents')).total;

      const res = await page.request.post(`/api/projects/${projectId}/agents`, {
        data: { provider: 'codex', name: `Codex-${handle}` },
      });
      await expectUnavailable(res);

      await openAgent(page, handle, projectId);
      await expect(connectorsList(page).getByText(`Codex-${handle}`, { exact: true })).toHaveCount(0);
      const listAfter = await page.request.get(`/api/projects/${projectId}/agents?pageSize=100`);
      expect(z.object({ total: z.number() }).parse(await ok(listAfter, 200, 'agents')).total).toBe(countBefore);
    });

    test('TC-20.2: renaming a Codex agent after Codex is disabled at the platform is refused with 409 plugin_unavailable; the name is unchanged and the row stays viewable', async ({
      page,
    }) => {
      const { handle, projectId } = await newRunProject(page);
      const name = `Codex-${handle}`;
      const agent = await createAgent(page.request, handle, projectId, { provider: 'codex', name });
      await saveCredential(page.request, agent.id, 'codex');
      await setPlatformPlugin(pa, 'codex', false);

      const res = await page.request.patch(`/api/agents/${agent.id}`, { data: { name: `${name}-renamed` } });
      await expectUnavailable(res);

      await openAgent(page, handle, projectId);
      await expect(connectorsList(page).getByText(name, { exact: true })).toBeVisible();
      await expect(connectorsList(page).getByText(`${name}-renamed`, { exact: true })).toHaveCount(0);
    });

    test('TC-20.3: reconnecting a connection after its connector is disabled at the org is refused with 409 plugin_unavailable; nothing is saved and the row reads Unavailable', async ({
      page,
    }) => {
      const { handle, projectId, orgId } = await newRunProject(page);
      const connection = await connectFake(page, projectId, 'token');
      await setOrgPlugin(page.request, orgId, 'fake', false);

      const res = await page.request.put(`/api/projects/${projectId}/connections/${connection.id}/credential`, {
        data: { method: 'token', fields: { token: 'fake-secret-replacement' } },
      });
      await expectUnavailable(res);

      const after = (await listConnections(page, projectId)).find((c) => c.id === connection.id);
      expect(after?.accountName, 'the connection is unchanged').toBe(connection.accountName);
      await page.goto(connectionsUrl(handle, projectId));
      await expect(connectorsList(page).getByText('Unavailable', { exact: true }).first()).toBeVisible();
    });
  });

  // ---- BR-22: the audit trail ----

  test.describe('BR-22: plugin toggles in the audit pages', () => {
    test('TC-22.1: disabling then enabling Codex on the platform adds two Platform audit entries with the actor, the plugin and the new state, and no secret', async ({
      browser,
    }) => {
      const context = await platformAdminContext(browser);
      try {
        const page = await context.newPage();
        await openPlatformPage(page);
        await switchOf(page, CODEX).click();
        const dialog = page.getByRole('dialog', { name: `Disable ${CODEX}?` });
        await dialog.getByRole('button', { name: 'Disable', exact: true }).click();
        await expect(rowOf(page, CODEX)).toContainText('Disabled');
        await switchOf(page, CODEX).click();
        await expect(rowOf(page, CODEX)).toContainText('Enabled');

        const latest = z
          .object({ items: z.array(PlatformAuditEntryDto) })
          .parse(
            await ok(await pa.get('/api/platform/audit?action=plugin.disabled&pageSize=1'), 200, 'platform audit'),
          );
        const actor = latest.items[0]?.actor?.name ?? '';
        expect(actor, 'the entry names its actor').not.toBe('');

        await page.goto(PLATFORM_AUDIT);
        await expect(pluginAuditRows(page).first()).toBeVisible({ timeout: 30_000 });
        const newest = pluginAuditRows(page).filter({ hasText: /codex/i });
        await expect(newest.nth(0)).toContainText(`${actor} enabled the plugin`);
        await expect(newest.nth(1)).toContainText(`${actor} disabled the plugin`);
        for (const index of [0, 1]) {
          expect(await newest.nth(index).innerText()).not.toMatch(/sk-ant|secret|password|auth_json|token/i);
        }
      } finally {
        await context.close();
      }
    });

    test('TC-22.2: disabling then enabling Codex in an org adds two Org audit entries with the actor, the plugin and the new state, and none on the Platform audit', async ({
      browser,
    }) => {
      const org = await newPluginOrg(browser, pa);
      try {
        await org.page.goto(orgPluginsPath(org.handle));
        await expect(heading(org.page)).toBeVisible();
        await switchOf(org.page, CODEX).click();
        const dialog = org.page.getByRole('dialog', { name: `Disable ${CODEX}?` });
        await dialog.getByRole('button', { name: 'Disable', exact: true }).click();
        await expect(rowOf(org.page, CODEX)).toContainText('Disabled');
        await switchOf(org.page, CODEX).click();
        await expect(rowOf(org.page, CODEX)).toContainText('Enabled');

        await org.page.goto(orgAuditPath(org.handle));
        await expect(org.page.getByRole('heading', { name: 'Audit log', level: 1 })).toBeVisible();
        const rows = pluginAuditRows(org.page);
        await expect(rows).toHaveCount(2, { timeout: 30_000 });
        // The actor, read from the API as TC-22.1 does, is named in both rows.
        const entries = z
          .object({ items: z.array(AuditEntryDto) })
          .parse(await ok(await org.page.request.get(`/api/orgs/${org.orgId}/audit?pageSize=100`), 200, 'org audit'));
        const actor = entries.items.find((e) => e.action === 'plugin.disabled')?.actor?.name ?? '';
        expect(actor, 'the entry names its actor').not.toBe('');
        await expect(rows.nth(0)).toContainText(`${actor} enabled the plugin`);
        await expect(rows.nth(0)).toContainText(/codex/i);
        await expect(rows.nth(1)).toContainText(`${actor} disabled the plugin`);
        await expect(rows.nth(1)).toContainText(/codex/i);
        for (const index of [0, 1]) {
          expect(await rows.nth(index).innerText()).not.toMatch(/sk-ant|secret|password|auth_json|token/i);
        }

        const platformEntries = await platformAuditFor(pa, org.orgId);
        expect(
          platformEntries.filter((e) => e.action.startsWith('plugin.')),
          'an org toggle is not a platform audit entry',
        ).toEqual([]);
      } finally {
        await org.close();
      }
    });
  });

  // ---- tier1 BR-17: the Gemini CLI plugin switched off ----

  test.describe('tier1 BR-17: Gemini CLI switched off', () => {
    const GEMINI = 'Gemini CLI';
    const rand = (): string => randomBytes(3).toString('hex');

    /** A Gemini CLI agent with a fake key on the project. */
    async function geminiAgent(page: Page, handle: string, projectId: string): Promise<string> {
      const agent = await createAgent(page.request, handle, projectId, {
        provider: 'gemini-cli',
        name: `Gemini-${rand()}`,
      });
      await saveCredential(page.request, agent.id, 'gemini-cli');
      return agent.id;
    }

    /** A person with the `admin` role over `scope`, in a context of their own, opens Add connector: no Gemini CLI. */
    async function expectNoGeminiChoice(
      browser: Browser,
      project: { handle: string; projectId: string; orgId: string },
    ): Promise<void> {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        await inviteAndSignIn(page, pa, project.orgId, `padmin-${rand()}`, 'admin', {
          type: 'project',
          projectIds: [project.projectId],
        });
        await openConnections(page, project.handle, project.projectId);
        const pane = await openAddConnector(page);
        await expect(pane.getByRole('radio', { name: CLAUDE, exact: true })).toBeVisible();
        await expect(pane.getByRole('radio', { name: GEMINI, exact: true })).toHaveCount(0);
      } finally {
        await context.close();
      }
    }

    async function switchOff(page: Page): Promise<void> {
      await switchOf(page, GEMINI).click();
      await page
        .getByRole('dialog', { name: `Disable ${GEMINI}?` })
        .getByRole('button', { name: 'Disable', exact: true })
        .click();
      await expect(rowOf(page, GEMINI)).toContainText('Disabled');
    }

    test('TC-17.1: a platform admin switches the Gemini CLI plugin off and a project admin no longer has the choice', async ({
      page,
      browser,
    }) => {
      const project = await newRunProject(page);
      const platformContext = await platformAdminContext(browser);
      try {
        const platform = await platformContext.newPage();
        await openPlatformPage(platform);
        await switchOff(platform);

        await expectNoGeminiChoice(browser, project);
      } finally {
        await setPlatformPlugin(pa, 'gemini-cli', true);
        await platformContext.close();
      }
    });

    test('TC-17.2: an org admin switches the Gemini CLI plugin off and a project admin no longer has the choice', async ({
      page,
      browser,
    }) => {
      const project = await newRunProject(page);
      const context = await browser.newContext();
      try {
        const admin = await context.newPage();
        await inviteAndSignIn(admin, pa, project.orgId, `oadmin-${rand()}`, 'admin', { type: 'org' });
        await admin.goto(orgPluginsPath(project.handle));
        await expect(heading(admin)).toBeVisible();
        await switchOff(admin);

        await expectNoGeminiChoice(browser, project);
      } finally {
        await setOrgPlugin(page.request, project.orgId, 'gemini-cli', true);
        await context.close();
      }
    });

    test('TC-17.3: Run now on a spawner naming a Gemini CLI agent with the plugin off makes a run that fails and never goes live', async ({
      page,
    }) => {
      const { handle, projectId } = await newRunProject(page);
      const agentId = await geminiAgent(page, handle, projectId);
      const name = `Nightly ${rand()}`;
      await ok(
        await page.request.post(`/api/projects/${projectId}/rules`, {
          data: {
            name,
            trigger: { type: 'schedule', cron: '0 9 * * 1', timeZone: 'Asia/Saigon' },
            enabled: false,
            kind: 'prompt',
            prompt: 'Update the docs.',
            agentId,
          },
        }),
        201,
        'create scheduled spawner',
      );
      try {
        await setPlatformPlugin(pa, 'gemini-cli', false);

        await page.goto(`/o/${handle}/p/${projectId}/desk/spawners`);
        await page.getByRole('button', { name: `More actions for ${name}` }).click();
        await page
          .getByRole('dialog', { name: `Actions for ${name}` })
          .getByRole('button', { name: 'Run now' })
          .click();
        await expect(page.getByText('Run started', { exact: true })).toBeVisible();
        let runId = '';
        await expect
          .poll(async () => {
            const runs = RunListResponse.parse(
              await ok(await page.request.get(`/api/projects/${projectId}/runs?pageSize=100`), 200, 'runs'),
            ).items;
            runId = runs.find((r) => r.ruleName === name)?.id ?? '';
            return runId;
          })
          .not.toBe('');

        await expectPluginDisabledFailure(page, handle, projectId, runId);
      } finally {
        await setPlatformPlugin(pa, 'gemini-cli', true);
      }
    });

    test('TC-17.4: a stopped Gemini CLI run resumes and goes live again with the plugin switched off', async ({
      page,
    }) => {
      const { handle, projectId } = await newRunProject(page);
      const agentId = await geminiAgent(page, handle, projectId);
      const command = `gemini-${rand()}`;
      // The comment below is on a PR; the helper's rules target issues unless told otherwise.
      await ruleWithAgent(page.request, handle, projectId, { command, agentId, target: 'any' });
      const runId = await commentOnNewTicket(page, handle, projectId, `/${command}`);
      try {
        await waitForStatus(page, runId, 'idle', 90_000);
        await ok(await page.request.post(`/api/runs/${runId}/stop`), 202, 'stop');
        await waitForStatus(page, runId, 'paused', 90_000);

        await setPlatformPlugin(pa, 'gemini-cli', false);

        const run = await runOf(page, runId);
        await page.goto(runUrl(handle, projectId, run.number));
        await expect(runHeader(page).getByText('Paused', { exact: true })).toBeVisible({ timeout: 15_000 });
        await page.getByRole('button', { name: 'Resume' }).click();

        await waitForStatus(page, runId, 'idle', 120_000);
        expect(FailureRun.parse(await runOf(page, runId)).failureCode).toBeNull();
      } finally {
        await cancelQuietly(page, runId);
        await setPlatformPlugin(pa, 'gemini-cli', true);
      }
    });
  });

  // ---- Connections page, BR-17 of the merge spec: a disabled plugin's rows ----

  test.describe('Connections BR-17: a disabled plugin on the merged page', () => {
    const rowFor = (page: Page, text: string): Locator =>
      connectorsList(page).getByRole('listitem').filter({ hasText: text });

    test('TC-17.1: a connector row of a plugin the org disabled reads Unavailable with no Reconnect action', async ({
      page,
    }) => {
      const { handle, projectId, orgId } = await newRunProject(page);
      const connection = (await listConnections(page, projectId)).find((c) => c.provider === 'fake');
      expect(connection, 'the project has its fake connection').toBeTruthy();
      await setOrgPlugin(page.request, orgId, 'fake', false);

      await openAgent(page, handle, projectId);
      const row = rowFor(page, connection?.accountName ?? '').first();
      await expect(row.getByText('Unavailable', { exact: true })).toBeVisible();
      await expect(row.getByRole('button', { name: 'Reconnect' })).toHaveCount(0);
      await expect(row.getByRole('button', { name: /^Edit/ })).toHaveCount(0);
      const menu = row.getByRole('button', { name: /^Actions for / });
      if ((await menu.count()) > 0) await menu.click();
      // The menu actions are buttons (ConnectionRow), so check them as buttons, not menu items.
      await expect(row.getByRole('button', { name: /^Edit/ })).toHaveCount(0);
      await expect(row.getByRole('button', { name: /^Reconnect/ })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Reconnect', exact: true })).toHaveCount(0);
    });

    test('TC-17.2: an agent row of a plugin the org disabled reads Unavailable and cannot be edited', async ({
      page,
    }) => {
      const { handle, projectId, orgId } = await newRunProject(page);
      const agent = await readAgent(page, projectId);
      await setOrgPlugin(page.request, orgId, 'claude', false);

      await openAgent(page, handle, projectId);
      const row = rowFor(page, agent.name).first();
      await expect(row.getByText('Unavailable', { exact: true })).toBeVisible();
      await expect(row.getByRole('button', { name: /^Edit / })).toHaveCount(0);
      await expect(row.getByRole('button', { name: 'View', exact: true })).toBeVisible();
    });

    test('TC-17.5: a plugin disabled while the Add connector pane is open shows its rows Unavailable after the reload', async ({
      page,
    }) => {
      const { handle, projectId, orgId } = await newRunProject(page);
      const connection = (await listConnections(page, projectId)).find((c) => c.provider === 'fake');
      expect(connection, 'the project has its fake connection').toBeTruthy();

      await openAgent(page, handle, projectId);
      await openAddConnector(page);
      await setOrgPlugin(page.request, orgId, 'fake', false);
      await page.reload();

      const row = rowFor(page, connection?.accountName ?? '').first();
      await expect(row.getByText('Unavailable', { exact: true })).toBeVisible({ timeout: 30_000 });
    });

    test('TC-17.6: a plugin the platform disabled reads Unavailable on a project admin Connections page', async ({
      page,
    }) => {
      const { handle, projectId } = await newRunProject(page);
      const connection = (await listConnections(page, projectId)).find((c) => c.provider === 'fake');
      expect(connection, 'the project has its fake connection').toBeTruthy();
      await setPlatformPlugin(pa, 'fake', false);

      await openAgent(page, handle, projectId);
      const row = rowFor(page, connection?.accountName ?? '').first();
      await expect(row.getByText('Unavailable', { exact: true })).toBeVisible();
      await expect(row.getByRole('button', { name: 'Reconnect' })).toHaveCount(0);
    });
  });
});
