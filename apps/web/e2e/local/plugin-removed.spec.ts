import { randomBytes } from 'node:crypto';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test';
import { ProviderDto, RunListResponse } from '@agentdesk/contracts';
import {
  AMPLE_LIMITS,
  API,
  FAKE_BOARD_SITE,
  PLATFORM_ADMIN_HANDLE,
  addFakeBoardTicket,
  asPlatformAdmin,
  listConnections,
  createOrg,
  createProjectWith,
  inviteAndSignIn,
  mapProviderUser,
  newProviderUser,
  ok,
  readAgent,
  saveCredential,
  seedOrgLimits,
  signInAs,
  waitForStatus,
} from './helpers';

/*
 * Local end-to-end for a provider whose plugin is removed from the deployment (BR-6: TC-6.1, TC-6.2, TC-6.3). Cases are in
 * ADR-0105. The installed plugins come from the stack's environment (`PROVIDER_PLUGINS`), so the
 * state needs three phases, like resources-over-allocated.spec.ts:
 *   phase 1, a stack with `fake-board` installed: an org with a `fake-board` project, one finished run and one ticket;
 *     a state file records them
 *   phase 2 (TC-6.1, TC-6.3), the same stack restarted with `PROVIDER_PLUGINS` lacking `fake-board`, for example
 *     PROVIDER_PLUGINS=fake-code scripts/runner-stack.sh up
 *     (keep the other plugins in the list): the connection shows Unavailable, the project a banner and its run is still
 *     listed; a command comment starts no run
 *   phase 3 (TC-6.2), the stack restarted with `fake-board` back: the connection is Working again, the banner is gone.
 *     Phase 3 deletes the state file.
 * Each phase skips on the other kind of stack, so a plain run of this file never reaches phases 2 and 3. To prove them,
 * run phase 1, restart without `fake-board`, run with `E2E_REQUIRE_PLUGIN_REMOVED=1`, restart with it, then run with
 * `E2E_REQUIRE_PLUGIN_RESTORED=1`: then a phase fails instead of skipping when the stack is not in the state it needs or
 * phase 1 left no state (docs/runbooks/tests-and-e2e.md §3a).
 */
test.describe.configure({ timeout: 300_000, mode: 'serial' });

const STATE = join(tmpdir(), 'agentdesk-e2e-plugin-removed.json');
const BOARD_PATH = 'dev/demo-2';
const REQUIRE_REMOVED = process.env['E2E_REQUIRE_PLUGIN_REMOVED'] === '1';
const REQUIRE_RESTORED = process.env['E2E_REQUIRE_PLUGIN_RESTORED'] === '1';

const SavedSchema = z.object({
  slug: z.string().min(1),
  adminHandle: z.string().min(1),
  memberHandle: z.string().min(1),
  memberProviderUserId: z.string().min(1),
  memberProviderLogin: z.string().min(1),
  connectionId: z.string().min(1),
  projectId: z.string().min(1),
  runId: z.string().min(1),
  ticketRef: z.string().min(1),
  email: z.string().min(1),
});
type Saved = z.infer<typeof SavedSchema>;

/** The state phase 1 left (`null` when there is none or it is not what phase 1 writes). */
async function readState(): Promise<Saved | null> {
  const text = await readFile(STATE, 'utf8').catch(() => null);
  if (text === null) return null;
  try {
    const parsed = SavedSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** True when the stack serves the `fake-board` plugin. */
async function boardInstalled(page: Page): Promise<boolean> {
  const list = z.array(ProviderDto).parse(await ok(await page.request.get('/api/providers'), 200, 'providers'));
  return list.some((p) => p.id === 'fake-board');
}

const tag = (): string => randomBytes(4).toString('hex');
const connectionsUrl = (slug: string, projectId: string): string => `/o/${slug}/p/${projectId}/desk/connections`;
const projectUrl = (slug: string, projectId: string): string => `/o/${slug}/p/${projectId}/runs`;
const connectionsList = (page: Page): Locator => page.getByRole('region', { name: 'Connections list' });
const addButton = (page: Page): Locator => page.getByRole('button', { name: 'Add connection', exact: true }).first();
/** The pane beside the list, opened on its plugin choices. */
const pane = (page: Page): Locator => page.getByRole('complementary');

async function runIds(page: Page, projectId: string): Promise<string[]> {
  const res = await ok(await page.request.get(`/api/projects/${projectId}/runs`), 200, 'project runs');
  return RunListResponse.parse(res).items.map((r) => r.id);
}

/** A new context signed in as `handle`; the caller closes it. */
async function signedIn(browser: Browser, handle: string, redirect = '/') {
  const ctx = await browser.newContext();
  const page = await signInAs(ctx, handle, redirect);
  return { ctx, page };
}

const REMOVED_ROW_TEXT =
  'Fake-board is not installed on this deployment. Its projects keep their history; runs cannot start until an operator adds it back.';

test.describe('BR-6: a removed provider plugin', () => {
  test('plugin removed, phase 1 (a stack with fake-board): a project on a fake-board board, one run and one ticket exist', async ({
    browser,
    request,
  }) => {
    const ready = await request.get(`${API}/readyz`).catch(() => null);
    expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`scripts/runner-stack.sh up\``).toBe(true);
    const pa = await asPlatformAdmin();
    const contexts = [];
    try {
      const probe = await signedIn(browser, PLATFORM_ADMIN_HANDLE);
      contexts.push(probe.ctx);
      const installed = await boardInstalled(probe.page);
      test.skip(!installed, 'phase 1 needs a stack with fake-board installed; phase 2 runs on the restarted one');

      const id = tag();
      const slug = `removed-${id}`;
      const org = await createOrg(pa, `Removed ${id}`, slug);
      await seedOrgLimits(pa, org.id, AMPLE_LIMITS);
      const adminHandle = `removed-admin-${id}`;
      const memberHandle = `removed-member-${id}`;
      const adminCtx = await browser.newContext();
      contexts.push(adminCtx);
      const admin = await adminCtx.newPage();
      await inviteAndSignIn(admin, pa, org.id, adminHandle, 'admin', { type: 'org' });
      const memberCtx = await browser.newContext();
      contexts.push(memberCtx);
      const member = await memberCtx.newPage();
      const { userId: memberUserId } = await inviteAndSignIn(member, pa, org.id, memberHandle, 'member', {
        type: 'org',
      });

      const email = `removed-${id}@board.test`;
      const { projectId, board } = await createProjectWith(admin, {
        connect: { method: 'app', account: 100_000 + Math.floor(Math.random() * 800_000) },
        repo: 'dev/demo',
        board: {
          path: BOARD_PATH,
          fields: { site: FAKE_BOARD_SITE, email, apiKey: `fake-secret-removed-${randomBytes(6).toString('hex')}` },
        },
        triggerMode: 'webhook',
        codeTriggerMode: 'webhook',
      });
      const agent = await readAgent(admin, projectId);
      await saveCredential(admin.request, agent.id, agent.provider);
      // A project made through the API has no rules: the comment's command needs one to start a run.
      await ok(
        await admin.request.post(`/api/projects/${projectId}/rules`, {
          data: {
            command: 'code-build',
            labelFilter: [],
            target: 'any',
            enabled: true,
            kind: 'prompt',
            prompt: 'Reply with one short sentence.',
          },
        }),
        201,
        'create rule',
      );

      // A comment starts a run only as a provider user mapped to the member on the board connection.
      const memberAccount = newProviderUser();
      await mapProviderUser(admin.request, {
        projectId,
        connectionId: board.id,
        providerUserId: memberAccount.providerUserId,
        login: memberAccount.providerLogin,
        userId: memberUserId,
      });

      const ticketRef = await addFakeBoardTicket(admin, BOARD_PATH);
      const res = await admin.request.post('/dev/fake/comments', {
        data: {
          provider: 'fake-board',
          repoPath: BOARD_PATH,
          ticketRef,
          body: '/code-build --fake-done',
          author: memberAccount.providerLogin,
          authorId: memberAccount.providerUserId,
          deliver: 'webhook',
          projectId,
        },
      });
      const startedText = await res.text();
      const started = z.object({ runId: z.string().optional() }).parse(JSON.parse(startedText));
      expect(started.runId, `comment status ${res.status()}: ${startedText}`).toBeTruthy();
      const runId = started.runId ?? '';
      await waitForStatus(admin, runId, 'done', 120_000);
      await ok(await admin.request.post(`/api/runs/${runId}/finish`), 202, 'finish run');
      await waitForStatus(admin, runId, 'succeeded', 60_000);

      const saved: Saved = {
        slug,
        adminHandle,
        memberHandle,
        memberProviderUserId: memberAccount.providerUserId,
        memberProviderLogin: memberAccount.providerLogin,
        connectionId: board.id,
        projectId,
        runId,
        ticketRef,
        email,
      };
      await writeFile(STATE, JSON.stringify(saved));
      console.log(
        'TC-6.1 phase 2: restart the stack with PROVIDER_PLUGINS lacking fake-board, then run phase 2 with E2E_REQUIRE_PLUGIN_REMOVED=1',
      );
    } finally {
      await Promise.all(contexts.map((c) => c.close().catch(() => null)));
      await pa.dispose().catch(() => null);
    }
  });

  test('TC-6.1: with fake-board removed its connection shows Unavailable without Reconnect, and its project a banner and its run', async ({
    browser,
  }) => {
    const saved = await readState();
    const probe = await signedIn(browser, PLATFORM_ADMIN_HANDLE);
    let installed: boolean;
    try {
      installed = await boardInstalled(probe.page);
    } finally {
      await probe.ctx.close().catch(() => null);
    }
    if (REQUIRE_REMOVED) {
      expect(installed, 'phase 2 needs a stack without fake-board: restart it without it in PROVIDER_PLUGINS').toBe(
        false,
      );
      expect(saved, 'phase 2 needs the state file that phase 1 writes: run phase 1 first').not.toBeNull();
    }
    test.skip(installed, 'phase 2 needs a stack without fake-board');
    test.skip(saved === null, 'needs the state file that phase 1 writes');
    if (saved === null) return;

    const { ctx, page } = await signedIn(browser, saved.adminHandle);
    try {
      await page.goto(connectionsUrl(saved.slug, saved.projectId));
      await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
      const row = connectionsList(page)
        .getByRole('listitem', { name: 'Fake-board connection', exact: true })
        .filter({ hasText: saved.email });
      await expect(row).toContainText('Unavailable');
      await expect(row).toContainText(REMOVED_ROW_TEXT);
      await expect(row.getByRole('button', { name: 'Reconnect', exact: true })).toHaveCount(0);
      // The Add pane offers the plugins that are installed: Fake still is, Fake Board is not.
      await addButton(page).click();
      const added = pane(page);
      await expect(added.getByRole('heading', { name: 'Add connection', level: 2, exact: true })).toBeVisible();
      await expect(added.getByRole('radio', { name: 'Fake', exact: true })).toBeVisible();
      await expect(added.getByRole('radio', { name: 'Fake Board', exact: true })).toHaveCount(0);

      await page.goto(projectUrl(saved.slug, saved.projectId));
      await expect(page.getByText('Fake-board is unavailable')).toBeVisible();
      expect(await runIds(page, saved.projectId)).toContain(saved.runId);
    } finally {
      await ctx.close().catch(() => null);
    }
  });

  test('TC-6.3: a command comment on a ticket of the removed board starts no run', async ({ browser }) => {
    const saved = await readState();
    const probe = await signedIn(browser, PLATFORM_ADMIN_HANDLE);
    let installed: boolean;
    try {
      installed = await boardInstalled(probe.page);
    } finally {
      await probe.ctx.close().catch(() => null);
    }
    if (REQUIRE_REMOVED) {
      expect(installed, 'phase 2 needs a stack without fake-board').toBe(false);
      expect(saved, 'phase 2 needs the state file that phase 1 writes').not.toBeNull();
    }
    test.skip(installed, 'phase 2 needs a stack without fake-board');
    test.skip(saved === null, 'needs the state file that phase 1 writes');
    if (saved === null) return;

    const { ctx, page } = await signedIn(browser, saved.memberHandle);
    try {
      const before = await runIds(page, saved.projectId);
      // The answer is not asserted: a stack without the plugin may refuse the comment. What matters is that no run starts.
      await page.request.post('/dev/fake/comments', {
        data: {
          provider: 'fake-board',
          repoPath: BOARD_PATH,
          ticketRef: saved.ticketRef,
          body: '/code-build --fake-done',
          author: saved.memberProviderLogin,
          authorId: saved.memberProviderUserId,
          deliver: 'webhook',
          projectId: saved.projectId,
        },
      });
      await expect
        .poll(async () => (await runIds(page, saved.projectId)).length, { timeout: 10_000 })
        .toBe(before.length);
      expect(await runIds(page, saved.projectId)).toEqual(before);
    } finally {
      await ctx.close().catch(() => null);
    }
  });

  test('TC-6.2: with fake-board installed again the connection is Working and the project shows no unavailable banner', async ({
    browser,
  }) => {
    const saved = await readState();
    const probe = await signedIn(browser, PLATFORM_ADMIN_HANDLE);
    let installed: boolean;
    try {
      installed = await boardInstalled(probe.page);
    } finally {
      await probe.ctx.close().catch(() => null);
    }
    if (REQUIRE_RESTORED) {
      expect(installed, 'phase 3 needs a stack with fake-board installed again').toBe(true);
      expect(saved, 'phase 3 needs the state file that phase 1 writes: run phase 1 first').not.toBeNull();
    }
    test.skip(!installed, 'phase 3 needs a stack with fake-board installed again');
    test.skip(saved === null, 'needs the state file that phase 1 writes');
    if (saved === null) return;
    // A plain run of this file on a stack that still has fake-board is phase 1's own stack: phase 3 only counts after
    // phase 2 has seen the removal, which E2E_REQUIRE_PLUGIN_RESTORED=1 asks for.
    test.skip(!REQUIRE_RESTORED, 'phase 3 runs with E2E_REQUIRE_PLUGIN_RESTORED=1 after phase 2');

    const { ctx, page } = await signedIn(browser, saved.adminHandle);
    try {
      await expect
        .poll(
          async () => {
            const list = await listConnections(page, saved.projectId);
            return list.find((c) => c.id === saved.connectionId)?.health;
          },
          { timeout: 30_000, intervals: [500, 1000, 2000] },
        )
        .toBe('working');

      await page.goto(connectionsUrl(saved.slug, saved.projectId));
      await expect(page.getByRole('heading', { name: 'Connections', level: 1 })).toBeVisible();
      const row = connectionsList(page)
        .getByRole('listitem', { name: 'Fake Board connection', exact: true })
        .filter({ hasText: saved.email });
      await expect(row).toContainText('Working');
      await expect(row).not.toContainText('Unavailable');

      await page.goto(projectUrl(saved.slug, saved.projectId));
      await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
      await expect(page.getByText(/is unavailable$/)).toHaveCount(0);
    } finally {
      await ctx.close().catch(() => null);
      await rm(STATE, { force: true });
    }
  });
});
