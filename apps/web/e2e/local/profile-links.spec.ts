import { randomBytes, randomInt } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { z } from 'zod';
import { AccessDto, LinkedAccountsDto, ProjectDto, SignInMethodsDto } from '@agentdesk/contracts';
import {
  acceptViaApi,
  AMPLE_LIMITS,
  API,
  asPlatformAdmin,
  commentOnNewTicket,
  connectFake,
  connectFakeBoard,
  createOrg,
  createProjectWith,
  inviteAndSignIn,
  inviteViaApi,
  linkedGroup,
  linkFakeAccount,
  ok,
  providerNameOf,
  runOf,
  seedOrgLimits,
  signInAndCreateProject,
  startFakeLink,
  unlinkFakeAccount,
  type RoleKey,
} from './helpers';

/*
 * Local end-to-end for linking provider accounts on the Profile page (spec "E2E requirements": BR-18, BR-19, BR-20,
 * BR-22 UI part, BR-23, BR-24). The fake identity flow hands out one fake account per number (login `e2e-<n>`, the same
 * for every person), so each case draws its own random numbers. A dev login already links a `fake` account for every
 * person, so a case that needs "not linked at fake" removes that row first. BR-21's refusal is in the mock spec
 * (`e2e/mock/profile.spec.ts`); the API int proves it.
 */

test.describe.configure({ timeout: 180_000 });

interface World {
  pa: APIRequestContext;
  orgId: string;
  slug: string;
  projectId: string;
  projectName: string;
  admin: Page;
}

let world: World;
const contexts: BrowserContext[] = [];
/** The admin's context lives for the whole file; every person a case signs in is closed when the case ends. */
let adminContext: BrowserContext | undefined;

// A pod has 4 GiB for the stack and every Chromium: one open context per person of the file starved the later cases
// (a page that never finished loading), so each case closes its own.
test.afterEach(async () => {
  const done = contexts.splice(0).filter((c) => c !== adminContext);
  if (adminContext !== undefined) contexts.push(adminContext);
  await Promise.all(done.map((c) => c.close().catch(() => null)));
});

test.beforeAll(async ({ browser, request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);

  const pa = await asPlatformAdmin();
  try {
    const tag = randomBytes(4).toString('hex');
    const slug = `link-${tag}`;
    const org = await createOrg(pa, `Linking ${tag}`, slug);
    await seedOrgLimits(pa, org.id, AMPLE_LIMITS);
    const ctx = await browser.newContext();
    contexts.push(ctx);
    adminContext = ctx;
    const admin = await ctx.newPage();
    await inviteAndSignIn(admin, pa, org.id, `link-admin-${tag}`, 'admin', { type: 'org' });
    // Given: a project whose code is on `fake` and whose board is on `fake-board`.
    const code = await connectFake(admin, 'app', randomInt(100_000, 999_999));
    const board = await connectFakeBoard(admin);
    const { projectId } = await createProjectWith(admin, { code, repo: 'dev/demo', board, boardPath: 'dev/demo-2' });
    const project = ProjectDto.parse(await ok(await admin.request.get(`/api/projects/${projectId}`), 200, 'project'));
    world = { pa, orgId: org.id, slug, projectId, projectName: project.name, admin };
  } catch (error) {
    await Promise.all(contexts.map((c) => c.close().catch(() => null)));
    await pa.dispose();
    throw error;
  }
});

test.afterAll(async () => {
  await Promise.all(contexts.map((c) => c.close().catch(() => null)));
  await world?.pa.dispose();
});

const accountNo = (): number => randomInt(100_000, 999_999);

/** A new person with `role` on the whole org, signed in on a page of their own. */
async function person(
  browser: Browser,
  role: RoleKey,
): Promise<{ page: Page; handle: string; email: string; userId: string }> {
  const ctx = await browser.newContext();
  contexts.push(ctx);
  const page = await ctx.newPage();
  const handle = `e2e-${randomBytes(4).toString('hex')}`;
  const { userId } = await inviteAndSignIn(page, world.pa, world.orgId, handle, role, { type: 'org' });
  return { page, handle, email: `${handle}@dev.local`, userId };
}

/** Removes the `fake` account a dev login linked, so "not linked at fake" holds. */
async function clearFakeLink(page: Page): Promise<void> {
  const groups = LinkedAccountsDto.parse(
    await ok(await page.request.get('/api/me/linked-accounts'), 200, 'linked accounts'),
  );
  for (const a of groups.find((g) => g.provider === 'fake')?.accounts ?? []) await unlinkFakeAccount(page, a.id);
}

const accountMenu = (page: Page) => page.getByRole('button', { name: /^Account menu for / });

test.describe('BR-18: Profile content', () => {
  test('TC-18.1: the account menu leads to Profile, which lists the linked accounts per provider and the sign-in methods', async ({
    browser,
  }) => {
    const { page, email, handle } = await person(browser, 'member');
    await clearFakeLink(page);
    const boardName = await providerNameOf(page, 'fake-board');
    const fakeName = await providerNameOf(page, 'fake');
    const a = accountNo();
    const b = accountNo();
    await linkFakeAccount(page, 'fake-board', a);
    await linkFakeAccount(page, 'fake-board', b);

    await page.goto('/');
    await accountMenu(page).click();
    const menu = page.getByRole('menu', { name: 'Account' });
    // A dev login names the person by the handle.
    await expect(menu.getByText(handle, { exact: true })).toBeVisible();
    await expect(menu.getByText(email, { exact: true })).toBeVisible();
    await expect(menu.getByRole('menuitem')).toHaveText(['Profile', 'My invitations', 'Logout']);
    await menu.getByRole('menuitem', { name: 'Profile' }).click();
    await expect(page).toHaveURL(/\/profile$/);

    await expect(page.getByRole('heading', { level: 2, name: 'Linked accounts' })).toBeVisible();
    const board = linkedGroup(page, boardName);
    for (const n of [a, b]) {
      const row = board.getByRole('listitem').filter({ hasText: `@e2e-${n}` });
      await expect(row).toContainText(/Linked \d{1,2} [A-Z][a-z]{2} \d{4}/);
      await expect(row.getByRole('button', { name: `Unlink @e2e-${n} (${boardName})` })).toBeVisible();
    }
    await expect(board.getByRole('button', { name: `Link another ${boardName} account` })).toBeVisible();
    const fake = linkedGroup(page, fakeName);
    await expect(fake).toContainText('Not linked');
    await expect(fake.getByRole('button', { name: 'Link', exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2, name: 'Sign-in methods' })).toBeVisible();
    // The section lists the methods the stack offers (GitHub and each configured OIDC provider), each with a name.
    const offered = SignInMethodsDto.parse(
      await ok(await page.request.get('/api/auth-methods'), 200, 'sign-in methods'),
    );
    const methodRows = page.getByRole('region', { name: 'Sign-in methods' }).getByRole('listitem');
    expect(offered.oidc.length + (offered.github ? 1 : 0), 'the stack offers a sign-in method').toBeGreaterThan(0);
    await expect(methodRows.first()).toBeVisible();
    for (const m of offered.oidc) await expect(methodRows.filter({ hasText: m.name }).first()).toBeVisible();
  });
});

test.describe('BR-19: link a provider account', () => {
  test('TC-19.1: Link at fake-board as account #1 returns to Profile with one row and a Linked banner', async ({
    browser,
  }) => {
    const { page } = await person(browser, 'member');
    const boardName = await providerNameOf(page, 'fake-board');
    const a = accountNo();
    await startFakeLink(page, 'fake-board', a);
    await expect(page.getByText(`Linked @e2e-${a}`, { exact: true })).toBeVisible();
    const rows = linkedGroup(page, boardName).getByRole('listitem');
    await expect(rows).toHaveCount(1);
    await expect(rows.first()).toContainText(`@e2e-${a}`);
  });

  test('TC-19.2: Link another as account #2 lists both accounts with their names', async ({ browser }) => {
    const { page } = await person(browser, 'member');
    const boardName = await providerNameOf(page, 'fake-board');
    const a = accountNo();
    const b = accountNo();
    await linkFakeAccount(page, 'fake-board', a);
    await startFakeLink(page, 'fake-board', b);
    const rows = linkedGroup(page, boardName).getByRole('listitem');
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: `@e2e-${a}` })).toHaveCount(1);
    await expect(rows.filter({ hasText: `@e2e-${b}` })).toHaveCount(1);
  });
});

test.describe('BR-20: an account linked to another user is refused', () => {
  test('TC-20.1: user B linking the account user A linked is refused with no name, and B keeps no row', async ({
    browser,
  }) => {
    const userA = await person(browser, 'member');
    const userB = await person(browser, 'member');
    const boardName = await providerNameOf(userB.page, 'fake-board');
    const n = accountNo();
    await linkFakeAccount(userA.page, 'fake-board', n);

    await startFakeLink(userB.page, 'fake-board', n);
    await expect(
      userB.page.getByText(`That ${boardName} account is already linked to another Agent Desk user.`, { exact: true }),
    ).toBeVisible();
    // It does not name user A, and B's rows are unchanged (none).
    await expect(userB.page.getByText(userA.handle)).toHaveCount(0);
    await expect(userB.page.getByText(`Linked @e2e-${n}`, { exact: true })).toHaveCount(0);
    const group = linkedGroup(userB.page, boardName);
    await expect(group).toContainText('Not linked');
    await expect(group.getByRole('listitem')).toHaveCount(0);
  });

  test('TC-20.2: one person links two different accounts at one provider with no refusal', async ({ browser }) => {
    const { page } = await person(browser, 'member');
    const boardName = await providerNameOf(page, 'fake-board');
    const a = accountNo();
    const b = accountNo();
    await linkFakeAccount(page, 'fake-board', a);
    await linkFakeAccount(page, 'fake-board', b);
    await expect(page.getByText(/already linked/)).toHaveCount(0);
    await expect(linkedGroup(page, boardName).getByRole('listitem')).toHaveCount(2);
  });
});

test.describe('BR-22: unlink one account', () => {
  test('TC-22.1: unlinking account #1 removes its row, keeps #2 and the earlier run still shows the person as owner', async ({
    browser,
  }) => {
    // Given: a person (owner of their own org) with a run they own and fake-board accounts #1 and #2 linked.
    const ctx = await browser.newContext();
    contexts.push(ctx);
    const page = await ctx.newPage();
    const { handle, projectId } = await signInAndCreateProject(page);
    const runsUrl = page.url();
    const me = AccessDto.parse(await ok(await page.request.get('/api/me/access'), 200, 'access'));
    const runId = await commentOnNewTicket(page, handle, projectId, '/code-review', handle);
    expect((await runOf(page, runId)).ownerUserId, 'the person owns the run').toBe(me.userId);
    const boardName = await providerNameOf(page, 'fake-board');
    const a = accountNo();
    const b = accountNo();
    await linkFakeAccount(page, 'fake-board', a);
    await linkFakeAccount(page, 'fake-board', b);

    try {
      await linkedGroup(page, boardName)
        .getByRole('button', { name: `Unlink @e2e-${a} (${boardName})` })
        .click();
      const dialog = page.getByRole('dialog', { name: `Unlink @e2e-${a}?` });
      await expect(dialog).toBeVisible();
      await dialog.getByRole('button', { name: 'Unlink', exact: true }).click();

      const rows = linkedGroup(page, boardName).getByRole('listitem');
      await expect(rows).toHaveCount(1);
      await expect(rows.first()).toContainText(`@e2e-${b}`);
      expect((await runOf(page, runId)).ownerUserId, 'the earlier run keeps the person as owner').toBe(me.userId);
      // The run page is still the person's own: it opens for them and it is the run they started.
      await page.goto(`${runsUrl}/${runId}`);
      await expect(page.getByRole('heading', { level: 1 }).first()).toBeVisible();
      await expect(page.getByRole('heading', { name: "You don't have access" })).toHaveCount(0);
      await expect(page).toHaveURL(new RegExp(`/runs/${runId}`));
      expect((await runOf(page, runId)).ownerUserId, 'the earlier run keeps the person as owner (API)').toBe(me.userId);
    } finally {
      await page.request.post(`/api/runs/${runId}/cancel`).catch(() => null);
    }
  });

  test('TC-22.4: Cancel in the unlink dialog removes nothing', async ({ browser }) => {
    const { page } = await person(browser, 'member');
    const boardName = await providerNameOf(page, 'fake-board');
    const a = accountNo();
    await linkFakeAccount(page, 'fake-board', a);
    await linkedGroup(page, boardName)
      .getByRole('button', { name: `Unlink @e2e-${a} (${boardName})` })
      .click();
    const dialog = page.getByRole('dialog', { name: `Unlink @e2e-${a}?` });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(linkedGroup(page, boardName).getByRole('listitem')).toHaveCount(1);
    const groups = LinkedAccountsDto.parse(await ok(await page.request.get('/api/me/linked-accounts'), 200, 'linked'));
    expect(groups.find((g) => g.provider === 'fake-board')?.accounts.map((x) => x.login)).toEqual([`e2e-${a}`]);
  });
});

test.describe('BR-23: the last sign-in method', () => {
  const methodsOf = async (page: Page) =>
    SignInMethodsDto.parse(await ok(await page.request.get('/api/auth-methods'), 200, 'sign-in methods'));

  /** The Dev SSO form of the fake issuer: the email the person types is who they are. */
  async function fillDevSso(page: Page, email: string): Promise<void> {
    await page.waitForURL(/\/dev\/oidc\/authorize/);
    await page.getByLabel('Email', { exact: true }).fill(email);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  }

  /** A member who signed in with the OIDC method `name` only (invited by that email). */
  async function oidcPerson(browser: Browser, name: string): Promise<{ page: Page; email: string }> {
    const ctx = await browser.newContext();
    contexts.push(ctx);
    const page = await ctx.newPage();
    const email = `e2e-${randomBytes(4).toString('hex')}@dev.local`;
    const invitation = await inviteViaApi(world.pa, world.orgId, email, 'member', { type: 'org' });
    await page.goto('/sign-in');
    await page.getByRole('button', { name: `Sign in with ${name}`, exact: true }).click();
    await fillDevSso(page, email);
    await page.waitForURL((u) => !u.pathname.startsWith('/dev/oidc') && !u.pathname.includes('/callback'));
    await acceptViaApi(page, invitation.id);
    await page.goto('/profile');
    return { page, email };
  }

  const methodRow = (page: Page, name: string) =>
    page.getByRole('region', { name: 'Sign-in methods' }).getByRole('listitem').filter({ hasText: name });

  test('TC-23.1: the only sign-in method cannot be removed: Remove is disabled with the hint and the method stays Added', async ({
    browser,
  }) => {
    const probe = await person(browser, 'viewer');
    const [first] = (await methodsOf(probe.page)).oidc;
    expect(
      first,
      'the stack needs an OIDC sign-in method (AUTH_OIDC_PROVIDERS, the Dev SSO of .env.example)',
    ).toBeTruthy();
    const { page } = await oidcPerson(browser, first?.name ?? '');
    const row = methodRow(page, first?.name ?? '');
    await expect(row).toContainText('Added');
    await expect(row.getByRole('button', { name: 'Remove' })).toBeDisabled();
    await expect(row).toContainText('You need at least one way to sign in.');
  });

  test('TC-23.2: POST /auth/unlink-account for the only method answers 400 FAILED_TO_UNLINK_LAST_ACCOUNT and the method stays', async ({
    browser,
  }) => {
    // Given: a person with one sign-in method. A dev login holds two better-auth accounts (credential and fake), so the
    // person signs in with the OIDC method alone, as in TC-23.1.
    const probe = await person(browser, 'viewer');
    const [first] = (await methodsOf(probe.page)).oidc;
    expect(
      first,
      'the stack needs an OIDC sign-in method (AUTH_OIDC_PROVIDERS, the Dev SSO of .env.example)',
    ).toBeTruthy();
    const { page } = await oidcPerson(browser, first?.name ?? '');
    const origin = new URL(page.url()).origin;
    const Accounts = z.array(z.object({ id: z.string(), providerId: z.string() }));
    const accounts = Accounts.parse(await ok(await page.request.get('/auth/list-accounts'), 200, 'list accounts'));
    // better-auth removes an account by its own id (not the providerId the case names): the only method's id.
    expect(
      accounts.map((x) => x.providerId),
      'one sign-in method',
    ).toEqual([first?.id]);
    const res = await page.request.post('/auth/unlink-account', {
      data: { accountId: accounts[0]?.id },
      headers: { origin },
    });
    expect(res.status(), await res.text()).toBe(400);
    expect(z.object({ code: z.string() }).parse(await res.json()).code).toBe('FAILED_TO_UNLINK_LAST_ACCOUNT');
    const left = Accounts.parse(await ok(await page.request.get('/auth/list-accounts'), 200, 'list accounts'));
    expect(left.map((x) => x.providerId)).toEqual([first?.id]);
  });

  test('TC-23.3: with two sign-in methods one can be removed; the other stays and its Remove is disabled', async ({
    browser,
  }) => {
    const probe = await person(browser, 'viewer');
    const offered = (await methodsOf(probe.page)).oidc;
    const [first, second] = offered;
    expect(
      offered.length,
      'the stack needs two OIDC sign-in methods in AUTH_OIDC_PROVIDERS (both may use the /dev/oidc issuer)',
    ).toBeGreaterThanOrEqual(2);
    const { page, email } = await oidcPerson(browser, first?.name ?? '');

    // Add the second method: it goes through the provider and back to Profile (OIDC linking is better-auth's link-social).
    await methodRow(page, second?.name ?? '')
      .getByRole('button', { name: 'Add' })
      .click();
    await fillDevSso(page, email);
    await page.waitForURL(/\/profile/);
    await expect(methodRow(page, first?.name ?? '')).toContainText('Added');
    await expect(methodRow(page, second?.name ?? '')).toContainText('Added');

    await methodRow(page, first?.name ?? '')
      .getByRole('button', { name: 'Remove' })
      .click();
    await expect(methodRow(page, first?.name ?? '')).toContainText('Not added');
    const rest = methodRow(page, second?.name ?? '');
    await expect(rest).toContainText('Added');
    await expect(rest.getByRole('button', { name: 'Remove' })).toBeDisabled();
  });
});

test.describe('BR-24: the unlinked-provider notice', () => {
  const projectUrl = () => `/o/${world.slug}/p/${world.projectId}/runs`;
  const banner = (page: Page, boardName: string) => page.getByText(`Link your ${boardName} account`, { exact: true });

  test('TC-24.1: a member with run:create and no fake-board account sees the banner on the project and "Needed by" on Profile', async ({
    browser,
  }) => {
    const { page } = await person(browser, 'member');
    const boardName = await providerNameOf(page, 'fake-board');
    await page.goto(projectUrl());
    await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
    await expect(banner(page, boardName)).toBeVisible();
    await expect(page.getByRole('link', { name: 'Link', exact: true })).toHaveAttribute('href', '/profile');

    await page.goto('/profile');
    const group = linkedGroup(page, boardName);
    await expect(group).toContainText('Not linked');
    await expect(group).toContainText(`Needed by ${world.projectName}`);
  });

  test('TC-24.2: a viewer of the project with no account linked sees no unlinked banner', async ({ browser }) => {
    const { page } = await person(browser, 'viewer');
    const boardName = await providerNameOf(page, 'fake-board');
    await page.goto(projectUrl());
    await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
    await expect(banner(page, boardName)).toHaveCount(0);
  });

  test('TC-24.3: after one fake-board account is linked the banner and "Needed by" are gone', async ({ browser }) => {
    const { page } = await person(browser, 'member');
    const boardName = await providerNameOf(page, 'fake-board');
    await linkFakeAccount(page, 'fake-board', accountNo());
    await page.goto(projectUrl());
    await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
    await expect(banner(page, boardName)).toHaveCount(0);
    await page.goto('/profile');
    await expect(linkedGroup(page, boardName)).toBeVisible();
    await expect(page.getByText(/^Needed by /)).toHaveCount(0);
  });
});
