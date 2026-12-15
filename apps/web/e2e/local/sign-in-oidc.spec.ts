import { randomBytes } from 'node:crypto';
import { expect, test, type APIRequestContext, type Browser, type BrowserContext, type Page } from '@playwright/test';
import pg from 'pg';
import { AccessDto, SignInMethodsDto } from '@agentdesk/contracts';
import { API, asPlatformAdmin, createOrg, inviteAndSignIn, inviteViaApi, ok } from './helpers';

/*
 * Local end-to-end for signing in through an OIDC identity provider (ADR-0103: BR-25, BR-26, BR-39,
 * BR-40, and BR-17's failure messages). The stack seeds the built-in fake issuer as a login method, "Dev SSO" (and
 * "Second Dev IdP"), when dev login is on. Its page asks for an email and has an "Email not verified" box that makes
 * the id token carry email_verified=false, and a "No email in the answer" box that leaves the email out of the id
 * token and of userinfo (TC-17.3). BR-40's zero and several methods are in the mock spec.
 */

test.describe.configure({ timeout: 180_000 });

const DEV_SSO = 'Dev SSO';
const DATABASE_URL =
  process.env['AGENTDESK_E2E_DATABASE_URL'] ?? 'postgres://postgres:postgres@localhost:54329/agentdesk';

let pa: APIRequestContext;
let orgId: string;
let orgSlug: string;
const contexts: BrowserContext[] = [];

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
  pa = await asPlatformAdmin();
  try {
    const tag = randomBytes(4).toString('hex');
    orgSlug = `oidc-${tag}`;
    orgId = (await createOrg(pa, `OIDC ${tag}`, orgSlug)).id;
  } catch (error) {
    await pa.dispose();
    throw error;
  }
});

test.afterAll(async () => {
  await Promise.all(contexts.map((c) => c.close().catch(() => null)));
  await pa?.dispose();
});

async function newPage(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext();
  contexts.push(ctx);
  return ctx.newPage();
}

const freshEmail = (): string => `e2e-${randomBytes(4).toString('hex')}@dev.local`;

/** How many user rows carry `email` (a direct read; the email only reaches the SQL as the bound parameter). */
async function usersWithEmail(email: string): Promise<number> {
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    // The local `pg` types expose the row count only, so the rows are counted by the server's answer.
    const res = await client.query('SELECT 1 FROM "user" WHERE lower(email) = $1', [email.toLowerCase()]);
    return res.rowCount ?? 0;
  } finally {
    await client.end();
  }
}

/** The "Sign in with Dev SSO" round trip: press it, then answer the issuer's form with `email`. */
async function signInWithDevSso(
  page: Page,
  email: string,
  opts: { unverified?: boolean; noEmail?: boolean } = {},
): Promise<void> {
  await page.goto('/sign-in');
  await page.getByRole('button', { name: `Sign in with ${DEV_SSO}`, exact: true }).click();
  await page.waitForURL(/\/dev\/oidc\/authorize/);
  await page.getByLabel('Email', { exact: true }).fill(email);
  if (opts.unverified) await page.getByLabel('Email not verified').check();
  if (opts.noEmail) await page.getByLabel('No email in the answer').check();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
}

const accessStatus = async (page: Page): Promise<number> => (await page.request.get('/api/me/access')).status();

test.describe('BR-40: Sign-in page methods', () => {
  test('TC-40.1: the page shows one "Sign in with" button for each enabled method the stack seeds, "Dev SSO" among them, and no other', async ({
    browser,
  }) => {
    const page = await newPage(browser);
    // The methods the stack offers: no method is on the page that the API does not offer.
    const methods = SignInMethodsDto.parse(
      await ok(await page.request.get('/api/auth-methods'), 200, 'sign-in methods'),
    );
    expect(
      methods.methods.map((m) => m.name),
      'the stack seeds the fake issuer as a login method',
    ).toContain(DEV_SSO);
    await page.goto('/sign-in');
    await expect(page.getByRole('button', { name: `Sign in with ${DEV_SSO}`, exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /^Sign in with / })).toHaveCount(methods.methods.length);
    for (const m of methods.methods) {
      await expect(page.getByRole('button', { name: `Sign in with ${m.name}`, exact: true })).toBeVisible();
    }
  });
});

test.describe('BR-25: OIDC sign-in with invitation', () => {
  test('TC-25.1: signing in at the fake issuer with an invited email makes one identity and Accept joins the org', async ({
    browser,
  }) => {
    const email = freshEmail();
    await inviteViaApi(pa, orgId, email, 'member', { type: 'org' });
    const page = await newPage(browser);

    await signInWithDevSso(page, email);
    await expect(page).toHaveURL(/\/invitations$/);
    await page.getByRole('button', { name: 'Accept', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/o/${orgSlug}/projects$`));

    const access = AccessDto.parse(await ok(await page.request.get('/api/me/access'), 200, 'access'));
    expect(access.userId, 'the person is signed in with an Agent Desk identity').toBeTruthy();
    expect(
      access.assignments.some((a) => a.roleKey === 'member' && a.scope.type === 'org'),
      'the person joined the org as a member through the invitation',
    ).toBe(true);
    expect(await usersWithEmail(email), 'exactly one identity exists').toBe(1);
  });
});

test.describe('BR-26: Email match is not merged', () => {
  test('TC-26.1 and TC-17.4: the issuer authenticating an email an existing user has is refused: banner, no session, no second user', async ({
    browser,
  }) => {
    // Given: a user exists with email E through the first method (a dev login).
    const handle = `e2e-${randomBytes(4).toString('hex')}`;
    const email = `${handle}@dev.local`;
    const existing = await newPage(browser);
    await inviteAndSignIn(existing, pa, orgId, handle, 'member', { type: 'org' });
    expect(await usersWithEmail(email)).toBe(1);

    const page = await newPage(browser);
    await signInWithDevSso(page, email);

    await expect(page.getByText('This email already has an Agent Desk account.', { exact: true })).toBeVisible();
    await expect(
      page.getByText('Sign in the way you did before, then add this method from your profile.', { exact: true }),
    ).toBeVisible();
    expect(await accessStatus(page), 'no session').toBe(401);
    expect(await usersWithEmail(email), 'no second user').toBe(1);
  });
});

test.describe('BR-39: Unverified OIDC email refused', () => {
  test('TC-39.1 and TC-17.2: an email_verified=false answer shows a "Sign-in failed" banner with a request id, no session and no account', async ({
    browser,
  }) => {
    const email = freshEmail();
    await inviteViaApi(pa, orgId, email, 'member', { type: 'org' });
    const page = await newPage(browser);

    await signInWithDevSso(page, email, { unverified: true });

    await expect(page.getByText('Sign-in failed', { exact: true })).toBeVisible();
    await expect(page.getByText(/^Request ID: \S+/)).toBeVisible();
    expect(await accessStatus(page), 'not signed in').toBe(401);
    expect(await usersWithEmail(email), 'no account exists').toBe(0);
  });

  test('TC-17.3: an answer with no email shows a "Sign-in failed" banner with a request id, no session and no account', async ({
    browser,
  }) => {
    const email = freshEmail();
    await inviteViaApi(pa, orgId, email, 'member', { type: 'org' });
    const page = await newPage(browser);

    await signInWithDevSso(page, email, { noEmail: true });

    await expect(page.getByText('Sign-in failed', { exact: true })).toBeVisible();
    await expect(page.getByText(/^Request ID: \S+/)).toBeVisible();
    expect(await accessStatus(page), 'not signed in').toBe(401);
    expect(await usersWithEmail(email), 'no account exists').toBe(0);
  });

  test('TC-17.1: an issuer account with no invitation is refused with "No invitation found for your email"', async ({
    browser,
  }) => {
    const email = freshEmail();
    const page = await newPage(browser);

    await signInWithDevSso(page, email);

    await expect(page.getByText('No invitation found for your email')).toBeVisible();
    expect(await accessStatus(page), 'not signed in').toBe(401);
    expect(await usersWithEmail(email), 'no account exists').toBe(0);
  });

  test('TC-39.2: an email_verified=true answer signs the person in', async ({ browser }) => {
    const email = freshEmail();
    await inviteViaApi(pa, orgId, email, 'member', { type: 'org' });
    const page = await newPage(browser);

    await signInWithDevSso(page, email);

    await expect(page).toHaveURL(/\/invitations$/);
    expect(await accessStatus(page), 'signed in').toBe(200);
  });
});
