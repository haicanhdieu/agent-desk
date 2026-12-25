import { randomBytes } from 'node:crypto';
import { ProjectDto, SetupScriptDto } from '@agentdesk/contracts';
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from '@playwright/test';
import { API, grant, inviteAndSignIn, ok, runHeader, runOf, repoPathOf } from './helpers';
import { buildCast, disposeCast, type Actor, type Cast } from './rbac-cast';

/*
 * Local end-to-end for the project menu and the project switch by role, on the real API (ADR-0101: BR-22, BR-24,
 * BR-68; the mock halves are in e2e/mock/side-nav.spec.ts). It holds the three cases that need the cast and M only:
 * TC-22.2, TC-24.1 and TC-68.1. The rest of the local side-nav cases are in side-nav-project-access.spec.ts, whose
 * shared setup (second org Y, N, X) is too much for one worker beside this one. The cast is: O owner, A admin on P1,
 * runs RB (B, P1), RC (C, P1) and RP2 (O, P2), all idle (they need a person). One more person is made: M (admin of P1,
 * member of P2). The cast and M serve every case of a worker, built in `beforeAll` and disposed in `afterAll`. Only
 * TC-68.1 writes (the setup scripts of P1 and P2).
 */

test.describe.configure({ timeout: 300_000 });

const FIRST = { timeout: 30_000 };
// Connections is a project item since #461 (apps/web/src/features/chrome/nav.ts: rights.connections).
const CONFIGURE = ['Connections', 'Repository and board', 'Runners', 'Skills', 'Spawners', 'Limits'];
const ADMINISTRATION = ['Members', 'Audit log'];
/** A project admin has agent:read but no org-level project:delete, so the Danger zone group is absent for them. */
const PROJECT_MENU = ['All projects', 'Runs', ...CONFIGURE, ...ADMINISTRATION];
const RUNS_ONLY = ['All projects', 'Runs'];
/** Each Agent destination now uses its own name as the h1. */
const headingOf = (name: string): string => name;

let cast: Cast;
let castBuilt: Cast | undefined;
let p1Names: { project: string; repo: string };
let p2Names: { project: string; repo: string };
/** M: admin of P1, member of P2. */
let mixed: Actor;
const extraContexts: BrowserContext[] = [];

async function newPerson(
  browser: Browser,
  handle: string,
  roleKey: 'admin' | 'member',
  scope: Parameters<typeof inviteAndSignIn>[5],
): Promise<Actor> {
  const ctx = await browser.newContext();
  extraContexts.push(ctx);
  const page = await ctx.newPage();
  const { userId } = await inviteAndSignIn(page, cast.pa, cast.orgId, handle, roleKey, scope);
  // Park the page on a light same-origin JSON document, so no actor page keeps the app (and its memory) open.
  await page.goto('/api/me/access');
  return { handle, userId, ctx, page, api: ctx.request };
}

test.beforeAll(async ({ browser, request }) => {
  // The cast (three runs awaited idle, one more person) takes longer than the 30 s hook timeout, and the tests' own
  // 5 minutes (describe.configure above) do not apply to hooks.
  test.setTimeout(300_000);
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
  castBuilt = await buildCast(browser);
  cast = castBuilt;
  const p1 = ProjectDto.parse(await ok(await cast.o.api.get(`/api/projects/${cast.p1}`), 200, 'P1'));
  p1Names = { project: p1.name, repo: repoPathOf(p1) };
  const p2 = ProjectDto.parse(await ok(await cast.o.api.get(`/api/projects/${cast.p2}`), 200, 'P2'));
  p2Names = { project: p2.name, repo: repoPathOf(p2) };

  const tag = randomBytes(3).toString('hex');
  mixed = await newPerson(browser, `rbac-m-${tag}`, 'admin', { type: 'project', projectIds: [cast.p1] });
  await grant(cast.pa, cast.orgId, mixed.userId, 'member', { type: 'project', projectId: cast.p2 });
});

/** Every actor page goes back to the light JSON document after a case, so one app page is open at a time. */
test.afterEach(async () => {
  const actors: Actor[] = [cast.o, cast.d, cast.a, cast.b, cast.c, cast.v, mixed];
  for (const who of actors) await who.page.goto('/api/me/access').catch(() => null);
});

test.afterAll(async () => {
  for (const ctx of extraContexts.splice(0)) await ctx.close().catch(() => null);
  const done = castBuilt;
  castBuilt = undefined;
  if (done) await disposeCast(done);
});

const projectUrl = (project: string, path: string): string => `/o/${cast.slug}/p/${project}/${path}`;

const projectMenu = (page: Page): Locator => page.getByRole('navigation', { name: 'Project menu' });
const current = (menu: Locator): Locator => menu.locator('[aria-current]');
const expandButton = (page: Page): Locator => page.getByRole('button', { name: 'Expand menu' });

/** The link texts of a menu, without the footer's repository and board links and the "needs you" count of the Runs item. */
async function menuLabels(menu: Locator): Promise<string[]> {
  return (await menu.locator('a:not(section a)').allTextContents()).map((t) => t.replace(/\d+ needs you$/, '').trim());
}

/** The address of a run page of the cast, read by its id. */
async function runPage(who: Actor, project: string, runId: string): Promise<string> {
  const run = await runOf(who.page, runId);
  return projectUrl(project, `runs/${run.number}`);
}

const switchButton = (page: Page): Locator => page.getByRole('button', { name: /^Switch project, currently/ });
const switcher = (page: Page): Locator => page.getByRole('dialog', { name: 'Projects' });

async function openSwitcher(page: Page): Promise<Locator> {
  await switchButton(page).click();
  await expect(switcher(page)).toBeVisible();
  return switcher(page);
}

/** The switcher's row of a project, found by its exact name ("demo" is a prefix of "demo-2"). */
const switcherRow = (menu: Locator, name: string): Locator =>
  menu.getByRole('link').filter({ has: menu.page().getByText(name, { exact: true }) });

async function switchTo(page: Page, name: string): Promise<void> {
  const menu = await openSwitcher(page);
  await switcherRow(menu, name).click();
}

test.describe('BR-22: the project menu for owner, org admin and project admin', () => {
  test('TC-22.2: the admin of P1 opens each Configure and Administration item, each with the same menu and that item current', async () => {
    const page = cast.a.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(projectUrl(cast.p1, 'runs'));
    const menu = projectMenu(page);
    await expect(menu.getByRole('link', { name: 'Audit log' })).toBeVisible(FIRST);
    for (const name of [...CONFIGURE, ...ADMINISTRATION]) {
      await menu.getByRole('link', { name, exact: true }).click();
      await expect(page.getByRole('heading', { level: 1, name: headingOf(name) })).toBeVisible(FIRST);
      await expect(menu.getByRole('link', { name, exact: true })).toHaveAttribute('aria-current', 'page');
      await expect(current(menu)).toHaveCount(1);
      await expect.poll(() => menuLabels(menu), FIRST).toEqual(PROJECT_MENU);
    }
    await expect(menu.getByRole('link', { name: 'Delete project', exact: true })).toHaveCount(0);
  });
});

test.describe('BR-24: rights do not carry across projects or orgs', () => {
  test('TC-24.1: an admin of P1 and member of P2 sees Configure and Administration on P1, and Runs and the repository only on P2 and its run page', async () => {
    const page = mixed.page;
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(projectUrl(cast.p1, 'runs'));
    const menu = projectMenu(page);
    await expect(menu.getByRole('link', { name: 'Audit log' })).toBeVisible(FIRST);
    await expect.poll(() => menuLabels(menu), FIRST).toEqual(PROJECT_MENU);
    await expect(menu.getByRole('link', { name: 'Delete project', exact: true })).toHaveCount(0);

    await page.goto(projectUrl(cast.p2, 'runs'));
    await expect(menu.getByRole('link', { name: /^Runs/ })).toBeVisible(FIRST);
    await expect.poll(() => menuLabels(menu), FIRST).toEqual(RUNS_ONLY);
    await expect(menu.getByText('Configure', { exact: true })).toHaveCount(0);
    await expect(menu.getByText('Administration', { exact: true })).toHaveCount(0);

    await page.goto(await runPage(mixed, cast.p2, cast.rp2));
    await expect(runHeader(page).getByRole('heading', { level: 1 })).toBeVisible(FIRST);
    await expandButton(page).click();
    await expect.poll(() => menuLabels(menu), FIRST).toEqual(RUNS_ONLY);
    await expect(menu.getByText('Configure', { exact: true })).toHaveCount(0);
    await expect(menu.getByText('Administration', { exact: true })).toHaveCount(0);
  });
});

test.describe('The project switcher', () => {
  test('TC-68.1: an unsaved setup line typed on P1 does not show on P2, which shows only its own saved script', async () => {
    const p1Script = `#!/usr/bin/env bash\necho setup-p1-${randomBytes(3).toString('hex')}\n`;
    const p2Script = `#!/usr/bin/env bash\necho setup-p2-${randomBytes(3).toString('hex')}\n`;
    const marker = `P1-UNSAVED-${randomBytes(3).toString('hex')}`;
    for (const [project, body] of [
      [cast.p1, p1Script],
      [cast.p2, p2Script],
    ] as const) {
      const before = SetupScriptDto.nullable().parse(
        await ok(await cast.o.api.get(`/api/projects/${project}/setup-script`), 200, 'setupScript.get'),
      );
      await ok(
        await cast.o.api.put(`/api/projects/${project}/setup-script`, {
          data: { body, baseVersion: before?.version ?? null },
        }),
        200,
        'setupScript.put',
      );
    }

    const page = cast.o.page;
    let asked = 0;
    const onDialog = (): void => {
      asked += 1;
    };
    page.on('dialog', onDialog);
    try {
      await page.goto(projectUrl(cast.p1, 'desk/runners?tab=script'));
      const editor = page.getByRole('textbox', { name: 'Setup script' });
      await expect(editor).toHaveValue(p1Script, FIRST);
      await editor.click();
      // The caret goes to the very end of the script (Control+End is not "end of text" on every platform).
      await editor.evaluate((el) => {
        if (el instanceof HTMLTextAreaElement) el.setSelectionRange(el.value.length, el.value.length);
      });
      await page.keyboard.type(`\n${marker}`);
      await expect(editor).toHaveValue(`${p1Script}\n${marker}`);

      await switchTo(page, p2Names.project);
      await expect(page).toHaveURL(new RegExp(`/o/${cast.slug}/p/${cast.p2}/desk/runners`), FIRST);
      await page.getByRole('tab', { name: 'Setup script' }).click();
      await expect(editor).toHaveValue(p2Script, FIRST);
      await expect(page.getByText(marker)).toHaveCount(0);
      await expect(page.getByText('Unsaved changes')).toHaveCount(0);

      await switchTo(page, p1Names.project);
      await page.getByRole('tab', { name: 'Setup script' }).click();
      await expect(editor).toHaveValue(p1Script, FIRST);
      await expect(page.getByText('Unsaved changes')).toHaveCount(0);
      expect(asked, 'no confirm was asked').toBe(0);
    } finally {
      page.off('dialog', onDialog);
    }
  });
});
