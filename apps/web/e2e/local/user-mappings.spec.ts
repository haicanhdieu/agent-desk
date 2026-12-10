import { randomBytes, randomInt } from 'node:crypto';
import { expect, test, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { IgnoredEventDto, SignInMethodsDto, UserMappingsPage, pageOf } from '@agentdesk/contracts';
import {
  acceptViaApi,
  AMPLE_LIMITS,
  API,
  asPlatformAdmin,
  createOrg,
  inviteViaApi,
  ok,
  postFakeComment,
  runOf,
  seedOrgLimits,
} from './helpers';
import { REPO_P1, buildCast, disposeCast, type Actor, type Cast } from './rbac-cast';

/*
 * Local end-to-end for managing provider user mappings (provider user mapping spec "E2E requirements": BR-6 TC-6.3,
 * BR-8 (API half), BR-9 TC-9.1 and TC-9.2, BR-25 TC-25.1 and TC-25.2).
 *
 * Mapping cases build a fresh org per case (`buildCast`): O owns the org, A is admin of project P1 only (no org grant),
 * V is an org-wide viewer (a lower role), B is a member with an active run RB, and every person is mapped on the org's
 * fake connection. TC-6.3 drives the Remove button of the Provider users page; the others use the real routes and the
 * real guard.
 *
 * BR-25 changes no sign-in code: the GitHub link and the Dev SSO sign-in (the same ones `sign-in-oidc.spec.ts` covers)
 * must still work, and Profile must still list and manage sign-in methods.
 */

test.describe.configure({ timeout: 300_000 });

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

const UNMAPPED = 'ignored_owner_unlinked';
const TRIGGER = '/rbac-run';

const peopleUrl = (slug: string, projectId: string, connectionId: string): string =>
  `/o/${slug}/p/${projectId}/desk/connections/${connectionId}/people`;
const mappingsPath = (projectId: string, connectionId: string): string =>
  `/api/projects/${projectId}/connections/${connectionId}/user-mappings`;

async function mappingsOf(who: Actor, projectId: string, connectionId: string): Promise<UserMappingsPage['items']> {
  return UserMappingsPage.parse(
    await ok(await who.api.get(`${mappingsPath(projectId, connectionId)}?pageSize=100`), 200, 'mappings'),
  ).items;
}

async function expectNoAccess(page: Page): Promise<void> {
  await expect(page.getByRole('heading', { level: 1, name: "You don't have access" })).toBeVisible();
  await expect(page.getByRole('button', { name: /^Remove the mapping for @/ })).toHaveCount(0);
}

test.describe('mapping management', () => {
  let cast: Cast;
  let built: Cast | undefined;
  let started: string[] = [];

  test.beforeEach(async ({ browser }) => {
    built = undefined;
    started = [];
    built = await buildCast(browser);
    cast = built;
  });

  test.afterEach(async () => {
    const done = built;
    built = undefined;
    if (done) {
      for (const run of started) await done.o.api.post(`/api/runs/${run}/cancel`).catch(() => null);
      await disposeCast(done);
    }
  });

  test.describe('BR-6: remove a mapping', () => {
    test('TC-6.3: after the admin removes M’s mapping, a comment from that account starts no run and M’s earlier run keeps its owner', async () => {
      const { o, b, p1, rb, slug, connectionId } = cast;
      // Given: B (M) is mapped to a provider account on the connection and owns the active run RB.
      const mapping = (await mappingsOf(o, p1, connectionId)).find((m) => m.userId === b.userId);
      expect(mapping, 'B is mapped on the connection').toBeTruthy();
      const providerUserId = mapping?.providerUserId ?? '';
      const login = mapping?.label ?? '';
      expect((await runOf(b.page, rb)).ownerUserId, 'RB is owned by B before').toBe(b.userId);

      // 1. Delete the mapping on the Provider users page.
      await o.page.goto(peopleUrl(slug, p1, connectionId));
      await o.page.getByRole('button', { name: `Remove the mapping for @${login}` }).click();
      const confirm = o.page.getByRole('dialog', { name: `Remove the mapping for @${login}?` });
      await confirm.getByRole('button', { name: 'Remove' }).click();
      await expect(o.page.getByRole('button', { name: `Remove the mapping for @${login}` })).toHaveCount(0);
      expect(
        (await mappingsOf(o, p1, connectionId)).some((m) => m.providerUserId === providerUserId),
        'the API no longer lists the mapping',
      ).toBe(false);

      // 2. Post a command comment on P1's ticket as that provider account through the fake provider.
      const number = randomInt(100_000, 1_000_000_000);
      await ok(
        await o.api.post('/dev/fake/tickets', {
          data: { repoPath: REPO_P1, number, kind: 'issue', title: `mapping gone ${randomBytes(3).toString('hex')}` },
        }),
        201,
        'fake ticket',
      );
      const comment = await postFakeComment(o.api, {
        side: 'code',
        repoPath: REPO_P1,
        ticketRef: String(number),
        body: TRIGGER,
        authorHandle: login,
        authorId: providerUserId,
        projectId: p1,
        deliver: 'webhook',
      });
      if (comment.runId) started.push(comment.runId);

      // Expected: no new run for the ticket, and RB still shows its owner.
      expect(comment.runId, `comment outcome ${comment.outcome}`).toBeUndefined();
      const ignoredFor = async (): Promise<IgnoredEventDto[]> =>
        pageOf(IgnoredEventDto)
          .parse(await ok(await o.api.get(`/api/projects/${p1}/ignored?pageSize=100`), 200, 'ignored list'))
          .items.filter((e) => e.ticketRef?.replace(/^#/, '') === String(number));
      await expect.poll(async () => (await ignoredFor()).length, { timeout: 60_000, intervals: [500, 1000] }).toBe(1);
      expect((await ignoredFor())[0]?.outcome, 'the ignored list shows the author as unmapped').toBe(UNMAPPED);
      expect((await runOf(b.page, rb)).ownerUserId, 'RB keeps B as its owner').toBe(b.userId);
    });
  });

  test.describe('BR-9: a project-only admin manages their own project and no other', () => {
    test('TC-9.1: an admin of P1 only lists the mappings of P1’s connection', async () => {
      const { a, o, b, p1, connectionId } = cast;
      const mapping = (await mappingsOf(o, p1, connectionId)).find((m) => m.userId === b.userId);
      expect(mapping, 'B is mapped on the connection').toBeTruthy();
      expect((await mappingsOf(a, p1, connectionId)).some((m) => m.id === mapping?.id)).toBe(true);
    });

    test('TC-9.2: the same admin gets 404 on list, create and delete for P2’s connection', async () => {
      const { a, o, b, p1, p2, connectionId, connectionIdP2 } = cast;
      await expectRefused(p2, a.api, connectionIdP2, '00000000-0000-4000-8000-000000000000', a.userId, 404);
      // Nothing changed: B is still mapped on P1.
      expect((await mappingsOf(o, p1, connectionId)).some((m) => m.userId === b.userId)).toBe(true);
    });
  });

  test.describe('BR-8: a lower role cannot manage mappings', () => {
    test('a viewer opens the Provider users URL and sees the no-access page, and list, create and delete answer 403', async () => {
      const { v, o, b, p1, slug, connectionId } = cast;
      await v.page.goto(peopleUrl(slug, p1, connectionId));
      await expectNoAccess(v.page);
      const mapping = (await mappingsOf(o, p1, connectionId)).find((m) => m.userId === b.userId);
      await expectRefused(p1, v.api, connectionId, mapping?.id ?? '', v.userId);
      expect((await mappingsOf(o, p1, connectionId)).some((m) => m.id === mapping?.id)).toBe(true);
    });
  });
});

/** GET, POST and DELETE on the connection's mappings each answer `status` (403 for a lower role, 404 for another project). */
async function expectRefused(
  projectId: string,
  api: APIRequestContext,
  connectionId: string,
  mappingId: string,
  ownUserId: string,
  status = 403,
): Promise<void> {
  const list = await api.get(mappingsPath(projectId, connectionId));
  expect(list.status(), `list: ${await list.text()}`).toBe(status);
  const create = await api.post(mappingsPath(projectId, connectionId), {
    data: { providerUserId: `fake-user-${randomBytes(4).toString('hex')}`, userId: ownUserId },
  });
  expect(create.status(), `create: ${await create.text()}`).toBe(status);
  const remove = await api.delete(`${mappingsPath(projectId, connectionId)}/${mappingId}`);
  expect(remove.status(), `delete: ${await remove.text()}`).toBe(status);
}

test.describe('BR-25: sign-in is unchanged and Profile still lists sign-in methods', () => {
  const contexts: BrowserContext[] = [];
  let pa: APIRequestContext;
  let orgId = '';

  test.beforeAll(async () => {
    pa = await asPlatformAdmin();
    const tag = randomBytes(4).toString('hex');
    const org = await createOrg(pa, `Sign-in ${tag}`, `signin-${tag}`);
    await seedOrgLimits(pa, org.id, AMPLE_LIMITS);
    orgId = org.id;
  });

  test.afterEach(async () => {
    await Promise.all(contexts.splice(0).map((c) => c.close().catch(() => null)));
  });

  test.afterAll(async () => {
    await pa?.dispose();
  });

  const methodsOf = async (page: Page) =>
    SignInMethodsDto.parse(await ok(await page.request.get('/api/auth-methods'), 200, 'sign-in methods'));

  const methodRow = (page: Page, name: string) =>
    page.getByRole('region', { name: 'Sign-in methods' }).getByRole('listitem').filter({ hasText: name });

  /** The Dev SSO form of the fake issuer: the email the person types is who they are. */
  async function fillDevSso(page: Page, email: string): Promise<void> {
    await page.waitForURL(/\/dev\/oidc\/authorize/);
    await page.getByLabel('Email', { exact: true }).fill(email);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  }

  test('TC-25.1: GitHub sign-in is offered, a person signs in with the custom OIDC provider and Profile lists the sign-in methods', async ({
    browser,
  }) => {
    const ctx = await browser.newContext();
    contexts.push(ctx);
    const page = await ctx.newPage();
    await page.goto('/sign-in');
    await expect(page.getByRole('link', { name: 'Sign in with GitHub' })).toBeVisible();
    // Step 1: "Sign in with GitHub" starts the GitHub flow: the sign-in call answers with the
    // provider's authorize page and the browser is sent there (the provider itself is not reached).
    await page.route(/^https:\/\/github\.com\//, (route) => route.abort());
    const githubStart = page.waitForResponse((r) => r.url().includes('/api/auth/sign-in/social'));
    await page.getByRole('link', { name: 'Sign in with GitHub' }).click();
    expect(await (await githubStart).json()).toMatchObject({
      url: expect.stringMatching(/^https:\/\/github\.com\/login\/oauth\/authorize/),
    });
    await page.unroute(/^https:\/\/github\.com\//);
    await page.goto('/sign-in');
    const offered = await methodsOf(page);
    const [first] = offered.oidc;
    expect(
      first,
      'the stack needs an OIDC sign-in method (AUTH_OIDC_PROVIDERS, the Dev SSO of .env.example)',
    ).toBeTruthy();
    const name = first?.name ?? '';

    const email = `e2e-${randomBytes(4).toString('hex')}@dev.local`;
    const invitation = await inviteViaApi(pa, orgId, email, 'member', { type: 'org' });
    await page.getByRole('button', { name: `Sign in with ${name}`, exact: true }).click();
    await fillDevSso(page, email);
    await page.waitForURL((u) => !u.pathname.startsWith('/dev/oidc') && !u.pathname.includes('/callback'));
    await acceptViaApi(page, invitation.id);

    await page.goto('/profile');
    await expect(page.getByRole('heading', { level: 2, name: 'Sign-in methods' })).toBeVisible();
    await expect(methodRow(page, name)).toContainText('Added');
    for (const m of offered.oidc) await expect(methodRow(page, m.name).first()).toBeVisible();
  });

  test('TC-25.2: on Profile a second sign-in method can be added and then removed', async ({ browser }) => {
    const ctx = await browser.newContext();
    contexts.push(ctx);
    const page = await ctx.newPage();
    await page.goto('/sign-in');
    const offered = (await methodsOf(page)).oidc;
    expect(
      offered.length,
      'the stack needs two OIDC sign-in methods in AUTH_OIDC_PROVIDERS (both may use the /dev/oidc issuer)',
    ).toBeGreaterThanOrEqual(2);
    const [first, second] = offered;

    const email = `e2e-${randomBytes(4).toString('hex')}@dev.local`;
    const invitation = await inviteViaApi(pa, orgId, email, 'member', { type: 'org' });
    await page.getByRole('button', { name: `Sign in with ${first?.name ?? ''}`, exact: true }).click();
    await fillDevSso(page, email);
    await page.waitForURL((u) => !u.pathname.startsWith('/dev/oidc') && !u.pathname.includes('/callback'));
    await acceptViaApi(page, invitation.id);
    await page.goto('/profile');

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
    await expect(methodRow(page, second?.name ?? '')).toContainText('Added');
  });
});
