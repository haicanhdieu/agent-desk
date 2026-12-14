import { randomBytes } from 'node:crypto';
import {
  expect,
  request,
  test,
  type APIRequestContext,
  type Browser,
  type BrowserContext,
  type Page,
} from '@playwright/test';
import {
  API,
  addLoginMethod,
  asPlatformAdmin,
  createOrg,
  devIssuer,
  grantPlatformAdmin,
  inviteAndSignIn,
  inviteViaApi,
  listLoginMethods,
  ok,
  platformAdminContext,
  removeLoginMethod,
  revokePlatformAdmin,
} from './helpers';

/**
 * The Login methods page and the sign-in it feeds, against the real stack (BR-2, BR-8, BR-10, BR-11, BR-12,
 * BR-16, BR-19, BR-23). The fake issuer ("Dev SSO", `/dev/oidc`) is the provider. The stack is seeded with two
 * enabled dev methods and dev login on, so the cases that need dev login OFF (TC-12.1 to TC-12.3, spec Q2) run only
 * on a stack started with `AUTH_DEV_LOGIN=false`, with `E2E_DEV_LOGIN_OFF=1` and `E2E_PLATFORM_ADMIN_COOKIE` set to a
 * platform admin's session cookie (`name=value`) taken before the restart; dev login cannot sign in then.
 * BR-24 (TC-24.1, TC-24.2) reads the Platform audit page for the five `login_method.*` actions.
 */
test.describe.configure({ mode: 'serial' });
test.setTimeout(90_000);

const SECRET = 'e2e-secret-not-real';
const PAGE_PATH = '/platform/login-methods';
const NAME = 'E2E OIDC';
const tag = randomBytes(3).toString('hex');

let pa: APIRequestContext;
let issuer = '';
let orgId = '';
let adminCtx: BrowserContext;
const contexts: BrowserContext[] = [];
const created: string[] = [];
/** Methods the cases switched off, so the seeded stack is put back as it was. */
const switchedOff = new Set<string>();
let adminEntryId = '';
let adminMemberCtx: BrowserContext;
let adminMember: { userId: string; email: string };
const people: { owner?: Role; admin?: Role; member?: Role } = {};

interface Role {
  ctx: BrowserContext;
  page: Page;
  api: APIRequestContext;
}

const rowOf = (page: Page, name: string) =>
  page.locator('tbody tr').filter({ has: page.getByRole('cell', { name, exact: true }) });
const dialog = (page: Page) => page.getByRole('dialog');
const field = (page: Page, label: string) => dialog(page).getByLabel(label, { exact: true });
const primary = (page: Page, name: string) => dialog(page).getByRole('button', { name, exact: true });

async function openPage(page: Page): Promise<void> {
  await page.goto(PAGE_PATH);
  await expect(page.getByRole('heading', { name: 'Login methods', level: 1 })).toBeVisible();
}

/** The login page of a person who is signed out. */
async function signedOutLoginPage(browser: Browser): Promise<Page> {
  const ctx = await browser.newContext();
  contexts.push(ctx);
  const page = await ctx.newPage();
  await page.goto('/sign-in');
  await expect(page.getByRole('heading', { name: 'Sign in to Agent Desk' })).toBeVisible();
  return page;
}

async function addViaDialog(page: Page, name: string, slug: string): Promise<void> {
  await page.getByRole('button', { name: 'Add login method' }).first().click();
  await dialog(page).getByRole('radio', { name: 'OpenID Connect' }).check({ force: true });
  await primary(page, 'Continue').click();
  await expect(dialog(page).getByRole('heading', { name: 'Before you start' })).toBeVisible();
  await field(page, 'Name').fill(name);
  await field(page, 'Slug').fill(slug);
  await field(page, 'Issuer URL').fill(issuer);
  await field(page, 'Client ID').fill('dev-client');
  await field(page, 'Client secret').fill(SECRET);
  await primary(page, 'Add login method').click();
}

async function addFake(name: string, slug: string): Promise<string> {
  const id = await addLoginMethod(pa, {
    pluginId: 'oidc',
    slug,
    name,
    config: { issuer, clientId: 'dev-client' },
    secrets: { clientSecret: SECRET },
  });
  created.push(id);
  return id;
}

async function idOf(name: string): Promise<string> {
  const found = (await listLoginMethods(pa)).find((m) => m.name === name);
  expect(found, `login method ${name} exists`).toBeTruthy();
  return found?.id ?? '';
}

async function setEnabled(api: APIRequestContext, id: string, enabled: boolean): Promise<void> {
  await ok(await api.patch(`/api/platform/login-methods/${id}`, { data: { enabled } }), 200, `set enabled ${enabled}`);
}

/** Switches every enabled method except `keep` off (dev login on, so any of them may go). */
async function onlyEnabled(api: APIRequestContext, keep: string): Promise<void> {
  for (const m of await listLoginMethods(api)) {
    if (m.id !== keep && m.enabled) {
      await setEnabled(api, m.id, false);
      switchedOff.add(m.id);
    }
  }
}

async function restoreEnabled(api: APIRequestContext): Promise<void> {
  for (const id of [...switchedOff]) {
    const res = await api.patch(`/api/platform/login-methods/${id}`, { data: { enabled: true } });
    expect([200, 404], `restore ${id}: ${await res.text()}`).toContain(res.status());
    switchedOff.delete(id);
  }
}

async function member(browser: Browser, role: 'owner' | 'admin' | 'member'): Promise<Role> {
  const ctx = await browser.newContext();
  contexts.push(ctx);
  const page = await ctx.newPage();
  await inviteAndSignIn(page, pa, orgId, `lm-${role}-${tag}`, role, { type: 'org' });
  return { ctx, page, api: ctx.request };
}

const validBody = {
  pluginId: 'oidc',
  slug: 'oidc-e2e-denied',
  name: 'E2E denied',
  config: { issuer: 'http://localhost:3000/dev/oidc', clientId: 'dev-client' },
  secrets: { clientSecret: SECRET },
};

/** A stack started with `AUTH_DEV_LOGIN=false`: dev login cannot sign anyone in, so only TC-12.1 to TC-12.3 run, with the supplied admin cookie. */
const DEV_LOGIN_OFF =
  process.env['E2E_DEV_LOGIN_OFF'] === '1' && (process.env['E2E_PLATFORM_ADMIN_COOKIE'] ?? '') !== '';

test.beforeEach(() => {
  test
    .info()
    .skip(
      DEV_LOGIN_OFF && !/^TC-12\.[123]:/.test(test.info().title),
      'this case signs in through dev login, which this stack has off',
    );
});

test.beforeAll(async ({ browser }) => {
  if (DEV_LOGIN_OFF) {
    pa = await request.newContext({
      baseURL: API,
      extraHTTPHeaders: { cookie: process.env['E2E_PLATFORM_ADMIN_COOKIE'] ?? '' },
    });
    // With dev login off the API takes an https issuer only; these cases never sign in, so it need not answer.
    issuer = 'https://login.e2e.example';
    for (const m of await listLoginMethods(pa)) if (m.slug.startsWith('oidc-e2e')) await removeLoginMethod(pa, m.id);
    return;
  }
  pa = await asPlatformAdmin();
  issuer = await devIssuer(pa);
  // A run that stopped half way leaves its methods behind: take them away first.
  for (const m of await listLoginMethods(pa)) if (m.slug.startsWith('oidc-e2e')) await removeLoginMethod(pa, m.id);
  adminCtx = await platformAdminContext(browser);
  const org = await createOrg(pa, `Login methods ${tag}`, `lm-${tag}`);
  orgId = org.id;
  people.owner = await member(browser, 'owner');
  people.admin = await member(browser, 'admin');
  people.member = await member(browser, 'member');
  // A person who is a member of the org and also a platform admin (BR-23).
  adminMemberCtx = await browser.newContext();
  contexts.push(adminMemberCtx);
  const page = await adminMemberCtx.newPage();
  const handle = `lm-pam-${tag}`;
  const { userId } = await inviteAndSignIn(page, pa, orgId, handle, 'member', { type: 'org' });
  adminMember = { userId, email: `${handle}@dev.local` };
  const granted = await grantPlatformAdmin(pa, adminMember.email);
  adminEntryId = granted.entry.id;
});

test.afterAll(async () => {
  try {
    await restoreEnabled(pa);
    for (const id of created) await removeLoginMethod(pa, id).catch(() => null);
    if (adminEntryId !== '') await revokePlatformAdmin(pa, adminEntryId).catch(() => null);
  } finally {
    await Promise.all(contexts.map((c) => c.close().catch(() => null)));
    await adminCtx?.close().catch(() => null);
    await pa?.dispose();
  }
});

test.describe('BR-2: a person who is not a platform admin is refused', () => {
  test('TC-2.2: an org owner gets the forbidden page and a 403 from the API, with no method shown', async () => {
    // The seeded dev methods are the "at least one method" of the case.
    const owner = people.owner;
    expect(owner).toBeTruthy();
    if (owner === undefined) return;
    await owner.page.goto(PAGE_PATH);
    await expect(owner.page.getByText("You don't have access", { exact: true })).toBeVisible();
    await expect(owner.page.getByText('This area is for platform admins.', { exact: true })).toBeVisible();
    await expect(owner.page.getByText('Dev SSO')).toHaveCount(0);
    await expect(owner.page.getByRole('table')).toHaveCount(0);

    const res = await owner.api.get('/api/platform/login-methods');
    expect(res.status()).toBe(403);
    expect(await res.text()).not.toContain('Dev SSO');
  });

  test('TC-2.3: an org admin and an org member are refused on the plugins and on creating a method, and nothing is created', async () => {
    const before = (await listLoginMethods(pa)).length;
    for (const who of [people.admin, people.member]) {
      expect(who).toBeTruthy();
      if (who === undefined) continue;
      expect((await who.api.get('/api/platform/login-plugins')).status()).toBe(403);
      const post = await who.api.post('/api/platform/login-methods', { data: validBody });
      expect(post.status(), await post.text()).toBe(403);
    }
    const after = await listLoginMethods(pa);
    expect(after.length, 'the list is unchanged').toBe(before);
    expect(after.some((m) => m.slug === validBody.slug)).toBe(false);
  });

  test('TC-2.4: with no session the API answers 401 and returns no method', async () => {
    const anonymous = await request.newContext({ baseURL: API });
    try {
      const res = await anonymous.get('/api/platform/login-methods');
      expect(res.status()).toBe(401);
      expect(await res.text()).not.toContain('Dev SSO');
    } finally {
      await anonymous.dispose();
    }
  });
});

test.describe('BR-8: a saved method persists and its secret is never shown', () => {
  test('TC-8.1: adding a generic OIDC method shows the toast and an Enabled row, before and after a reload', async () => {
    const page = await adminCtx.newPage();
    await openPage(page);
    await addViaDialog(page, 'E2E OIDC', 'oidc-e2e-main');
    await expect(page.getByText('Login method added')).toBeVisible();
    await expect(rowOf(page, 'E2E OIDC')).toContainText('Enabled');
    created.push(await idOf('E2E OIDC'));

    await page.reload();
    await expect(rowOf(page, 'E2E OIDC')).toContainText('Enabled');
    await page.close();
  });

  test('TC-8.2: Edit shows the secret as Stored with Replace, and no secret value is on the page or in the list API', async () => {
    const page = await adminCtx.newPage();
    await openPage(page);
    await rowOf(page, 'E2E OIDC').getByRole('button', { name: 'Edit E2E OIDC' }).click();

    await expect(dialog(page).getByText('Stored', { exact: true })).toBeVisible();
    await expect(dialog(page).getByRole('button', { name: 'Replace Client secret' })).toBeVisible();
    await expect(dialog(page).getByText('Stored encrypted. Leave it to keep it.')).toBeVisible();
    await expect(page.getByText(SECRET)).toHaveCount(0);
    await expect(page.locator(`input[value="${SECRET}"]`)).toHaveCount(0);

    const list = await adminCtx.request.get('/api/platform/login-methods?pageSize=100');
    expect(list.status()).toBe(200);
    expect(await list.text()).not.toContain(SECRET);
    await page.close();
  });
});

test.describe('BR-10, BR-11: disable, enable and remove', () => {
  test('TC-10.1: Disable shows a Disabled row with an Enable button and takes its button off the login page', async ({
    browser,
  }) => {
    const page = await adminCtx.newPage();
    await openPage(page);
    await rowOf(page, NAME)
      .getByRole('button', { name: `Disable ${NAME}` })
      .click();

    await expect(rowOf(page, NAME)).toContainText('Disabled');
    await expect(rowOf(page, NAME).getByRole('button', { name: `Enable ${NAME}` })).toHaveText('Enable');
    const login = await signedOutLoginPage(browser);
    await expect(login.getByRole('button', { name: `Sign in with ${NAME}`, exact: true })).toHaveCount(0);
    await expect(login.getByRole('button', { name: 'Sign in with Dev SSO', exact: true })).toBeVisible();
    await page.close();
  });

  test('TC-10.2: Enable shows an Enabled row and brings its button back', async ({ browser }) => {
    const page = await adminCtx.newPage();
    await openPage(page);
    await rowOf(page, NAME)
      .getByRole('button', { name: `Enable ${NAME}` })
      .click();

    await expect(rowOf(page, NAME)).toContainText('Enabled');
    const login = await signedOutLoginPage(browser);
    await expect(login.getByRole('button', { name: `Sign in with ${NAME}`, exact: true })).toBeVisible();
    await page.close();
  });

  test('TC-10.3: the row button shows "Working…" while the request runs, then the new state', async () => {
    const page = await adminCtx.newPage();
    await page.route('**/api/platform/login-methods/*', async (route) => {
      if (route.request().method() === 'PATCH') await new Promise((resolve) => setTimeout(resolve, 1500));
      await route.continue();
    });
    await openPage(page);
    await rowOf(page, NAME)
      .getByRole('button', { name: `Disable ${NAME}` })
      .click();

    await expect(rowOf(page, NAME).getByRole('button', { name: `Disable ${NAME}` })).toHaveText('Working…');
    await expect(rowOf(page, NAME)).toContainText('Disabled');
    await expect(rowOf(page, NAME).getByRole('button', { name: `Enable ${NAME}` })).toHaveText('Enable');
    await setEnabled(pa, await idOf(NAME), true);
    await page.close();
  });

  test('TC-11.2: Cancel in the remove dialog keeps the row and its login button', async ({ browser }) => {
    const page = await adminCtx.newPage();
    await openPage(page);
    await rowOf(page, NAME)
      .getByRole('button', { name: `Remove ${NAME}` })
      .click();
    await dialog(page).getByRole('button', { name: 'Cancel', exact: true }).click();

    await expect(dialog(page)).toHaveCount(0);
    await expect(rowOf(page, NAME)).toBeVisible();
    const login = await signedOutLoginPage(browser);
    await expect(login.getByRole('button', { name: `Sign in with ${NAME}`, exact: true })).toBeVisible();
    await page.close();
  });

  test('TC-11.1: Remove asks first, then the row and the login button are gone', async ({ browser }) => {
    const page = await adminCtx.newPage();
    await openPage(page);
    await rowOf(page, NAME)
      .getByRole('button', { name: `Remove ${NAME}` })
      .click();

    await expect(dialog(page).getByRole('heading', { name: `Remove ${NAME}?` })).toBeVisible();
    await expect(
      dialog(page).getByText(
        'The button leaves the login page and the stored secret is deleted. People who signed in only with it cannot sign in by it again.',
      ),
    ).toBeVisible();
    await primary(page, 'Remove').click();

    await expect(rowOf(page, NAME)).toHaveCount(0);
    const login = await signedOutLoginPage(browser);
    await expect(login.getByRole('button', { name: `Sign in with ${NAME}`, exact: true })).toHaveCount(0);
    await expect(login.getByRole('button', { name: 'Sign in with Dev SSO', exact: true })).toBeVisible();
    await page.close();
  });
});

test.describe('BR-12: the last enabled method', () => {
  const off = process.env['E2E_DEV_LOGIN_OFF'] === '1';
  const cookie = process.env['E2E_PLATFORM_ADMIN_COOKIE'] ?? '';

  test('TC-12.4: with dev login on, the last enabled method is switched off without a refusal', async () => {
    const id = await addFake('E2E Last', 'oidc-e2e-last');
    await onlyEnabled(pa, id);
    try {
      const page = await adminCtx.newPage();
      await openPage(page);
      await rowOf(page, 'E2E Last').getByRole('button', { name: 'Disable E2E Last' }).click();

      await expect(rowOf(page, 'E2E Last')).toContainText('Disabled');
      await expect(page.getByText('Could not disable E2E Last')).toHaveCount(0);
      await page.close();
    } finally {
      await restoreEnabled(pa);
    }
  });

  test.describe('with dev login off', () => {
    test.skip(
      !off || cookie === '',
      'needs a stack with AUTH_DEV_LOGIN=false, E2E_DEV_LOGIN_OFF=1 and E2E_PLATFORM_ADMIN_COOKIE',
    );
    let api: APIRequestContext;
    let ctx: BrowserContext;

    test.beforeAll(async ({ browser }) => {
      api = await request.newContext({ baseURL: API, extraHTTPHeaders: { cookie } });
      ctx = await browser.newContext({ extraHTTPHeaders: { cookie } });
    });
    test.afterAll(async () => {
      await ctx?.close().catch(() => null);
      await api?.dispose();
    });

    async function justOne(name: string, slug: string): Promise<string> {
      const id = await addLoginMethod(api, {
        pluginId: 'oidc',
        slug,
        name,
        config: { issuer, clientId: 'dev-client' },
        secrets: { clientSecret: SECRET },
      });
      created.push(id);
      await onlyEnabled(api, id);
      return id;
    }

    test('TC-12.1: disabling the only enabled method is refused with a banner and the row stays Enabled', async () => {
      await justOne(NAME, 'oidc-e2e-off1');
      const page = await ctx.newPage();
      await openPage(page);
      await rowOf(page, NAME)
        .getByRole('button', { name: `Disable ${NAME}` })
        .click();

      await expect(page.getByText(`Could not disable ${NAME}`)).toBeVisible();
      await expect(page.getByText(/It is the last enabled method\. Enable another one first\./)).toBeVisible();
      await expect(page.getByText(/Request ID: \S+/)).toBeVisible();
      await expect(rowOf(page, NAME)).toContainText('Enabled');
      await page.close();
    });

    test('TC-12.2: removing the only enabled method is refused, the row and the login button stay', async ({
      browser,
    }) => {
      const page = await ctx.newPage();
      await openPage(page);
      await rowOf(page, NAME)
        .getByRole('button', { name: `Remove ${NAME}` })
        .click();
      await primary(page, 'Remove').click();

      await expect(page.getByText(`Could not remove ${NAME}`)).toBeVisible();
      await expect(page.getByText(/It is the last enabled method\. Enable another one first\./)).toBeVisible();
      await expect(rowOf(page, NAME)).toBeVisible();
      const login = await signedOutLoginPage(browser);
      await expect(login.getByRole('button', { name: `Sign in with ${NAME}`, exact: true })).toBeVisible();
      await page.close();
    });

    test('TC-12.3: with two enabled methods the first disable works and the second is refused', async () => {
      const second = await addFake('E2E Second', 'oidc-e2e-off2');
      expect(second).toBeTruthy();
      const page = await ctx.newPage();
      await openPage(page);
      await rowOf(page, 'E2E Second').getByRole('button', { name: 'Disable E2E Second' }).click();
      await expect(rowOf(page, 'E2E Second')).toContainText('Disabled');

      await rowOf(page, NAME)
        .getByRole('button', { name: `Disable ${NAME}` })
        .click();
      await expect(page.getByText(`Could not disable ${NAME}`)).toBeVisible();
      await expect(rowOf(page, NAME)).toContainText('Enabled');
      await page.close();
    });
  });
});

test.describe('BR-16, BR-17: the button goes to the provider and back signed in', () => {
  async function approve(page: Page, email: string): Promise<void> {
    await page.waitForURL(/\/dev\/oidc\/authorize/);
    await page.getByLabel('Email', { exact: true }).fill(email);
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  }

  test('TC-16.1: a person sent to the login page from a protected page returns to it signed in', async ({
    browser,
  }) => {
    await addFake('E2E Fake', 'oidc-e2e-fake');
    const email = `lm-in-${randomBytes(4).toString('hex')}@dev.local`;
    await inviteViaApi(pa, orgId, email, 'member', { type: 'org' });
    const ctx = await browser.newContext();
    contexts.push(ctx);
    const page = await ctx.newPage();
    await page.goto('/profile');
    await page.waitForURL(/\/sign-in/);
    // The sign-in call is held back so the busy label can be seen.
    await page.route('**/api/auth/sign-in/**', async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await route.continue();
    });
    const button = page.getByRole('button', { name: 'Sign in with E2E Fake', exact: true });
    await button.click();
    await expect(page.getByRole('button', { name: 'Signing in…' })).toBeVisible();
    await approve(page, email);

    await expect(page).toHaveURL(/\/profile$/);
    const access = await ctx.request.get('/api/me/access');
    expect(access.status(), 'signed in').toBe(200);
  });

  test('TC-16.2: a person who opens the login page directly lands on the default page signed in', async ({
    browser,
  }) => {
    const email = `lm-in-${randomBytes(4).toString('hex')}@dev.local`;
    await inviteViaApi(pa, orgId, email, 'member', { type: 'org' });
    const page = await signedOutLoginPage(browser);
    await page.getByRole('button', { name: 'Sign in with E2E Fake', exact: true }).click();
    await approve(page, email);

    await expect(page).toHaveURL(/\/invitations$/);
    expect((await page.request.get('/api/me/access')).status()).toBe(200);
  });
});

test.describe('BR-19: a new method needs no restart', () => {
  test('TC-19.1 and TC-19.2: the button appears on a reload of the open login page and leads to the provider', async ({
    browser,
  }) => {
    const login = await signedOutLoginPage(browser);
    await expect(login.getByRole('button', { name: 'Sign in with E2E Live', exact: true })).toHaveCount(0);

    await addFake('E2E Live', 'oidc-e2e-live');
    await login.reload();
    const button = login.getByRole('button', { name: 'Sign in with E2E Live', exact: true });
    await expect(button).toBeVisible();

    await button.click();
    await login.waitForURL(/\/dev\/oidc\/authorize/);
    await expect(login.getByLabel('Email', { exact: true })).toBeVisible();
  });
});

test.describe('BR-23: a platform admin who is an org member', () => {
  test('TC-23.1: the page and Add work, and the org stays as it was', async () => {
    const api = adminMemberCtx.request;
    const snapshot = async () => ({
      members: await ok(await pa.get(`/api/platform/orgs/${orgId}/members?pageSize=100`), 200, 'org members'),
      projects: await ok(await api.get('/api/projects?pageSize=100'), 200, 'org projects'),
    });
    const before = await snapshot();

    const page = await adminMemberCtx.newPage();
    await openPage(page);
    await addViaDialog(page, 'E2E Member Admin', 'oidc-e2e-pam');
    await expect(rowOf(page, 'E2E Member Admin')).toContainText('Enabled');
    created.push(await idOf('E2E Member Admin'));
    await page.goto(`/o/lm-${tag}/projects`);
    await expect(page).toHaveURL(new RegExp(`/o/lm-${tag}/projects$`));
    await page.close();

    expect(await snapshot(), 'the org projects, members and roles are unchanged').toEqual(before);
  });

  test('TC-23.2: an org member who is not a platform admin gets the forbidden page and no menu entry', async () => {
    const who = people.member;
    expect(who).toBeTruthy();
    if (who === undefined) return;
    await who.page.goto(PAGE_PATH);
    await expect(who.page.getByText("You don't have access", { exact: true })).toBeVisible();
    await expect(who.page.getByRole('link', { name: 'Login methods' })).toHaveCount(0);
    await who.page.goto('/');
    await expect(who.page.getByRole('link', { name: 'Login methods' })).toHaveCount(0);
  });
});

test.describe('BR-24: audit entries', () => {
  const AUDIT_SECRET = 'audit-secret-not-real';
  const ACTIONS = ['created', 'updated', 'disabled', 'enabled', 'deleted'] as const;

  /** Every login_method.* audit entry, newest first, from the audit route as a platform admin. */
  async function loginMethodEntries(): Promise<{ action: string; target: { label: string | null } }[]> {
    const out: { action: string; target: { label: string | null } }[] = [];
    for (const kind of ACTIONS) {
      const res = await pa.get(`/api/platform/audit?action=login_method.${kind}&pageSize=100`);
      const body = (await ok(res, 200, `audit login_method.${kind}`)) as {
        items: { action: string; target: { label: string | null } }[];
      };
      out.push(...body.items);
    }
    return out;
  }

  test('TC-24.1: add, edit, disable, enable and remove each leave one entry on the audit page, and no secret value', async () => {
    const slug = `oidc-e2e-audit-${tag}`;
    const page = await adminCtx.newPage();
    await openPage(page);
    await page.getByRole('button', { name: 'Add login method' }).first().click();
    await dialog(page).getByRole('radio', { name: 'OpenID Connect' }).check({ force: true });
    await primary(page, 'Continue').click();
    await field(page, 'Name').fill('E2E Audit');
    await field(page, 'Slug').fill(slug);
    await field(page, 'Issuer URL').fill(issuer);
    await field(page, 'Client ID').fill('dev-client');
    await field(page, 'Client secret').fill(AUDIT_SECRET);
    await primary(page, 'Add login method').click();
    await expect(rowOf(page, 'E2E Audit')).toContainText('Enabled');
    const id = await idOf('E2E Audit');
    created.push(id);
    // The seeded dev methods are the second enabled method the last-method guard needs.
    await ok(await pa.patch(`/api/platform/login-methods/${id}`, { data: { name: 'E2E Audit 2' } }), 200, 'rename');
    await setEnabled(pa, id, false);
    await setEnabled(pa, id, true);
    await removeLoginMethod(pa, id);

    const mine = (await loginMethodEntries()).filter((e) => e.target.label === slug);
    expect(mine.map((e) => e.action).sort()).toEqual(ACTIONS.map((a) => `login_method.${a}`).sort());

    await page.goto('/platform/audit');
    await expect(page.getByRole('heading', { name: 'Audit log', level: 1 })).toBeVisible();
    for (const sentence of ['added', 'updated', 'disabled', 'enabled', 'removed']) {
      await expect(
        page.locator('tbody tr').filter({ hasText: `${sentence} the login method ${slug}` }),
        sentence,
      ).toHaveCount(1);
    }
    expect(await page.locator('body').innerText()).not.toContain(AUDIT_SECRET);
    expect(JSON.stringify(await loginMethodEntries())).not.toContain(AUDIT_SECRET);
    await page.close();
  });

  test('TC-24.2: a rejected add leaves no audit entry', async () => {
    const before = (await loginMethodEntries()).length;
    const res = await pa.post('/api/platform/login-methods', {
      data: {
        pluginId: 'oidc',
        slug: `oidc-e2e-bad-${tag}`,
        name: 'E2E Rejected',
        config: { issuer: 'not a url', clientId: 'dev-client' },
        secrets: { clientSecret: SECRET },
      },
    });
    expect(res.status(), await res.text()).toBeGreaterThanOrEqual(400);
    expect(res.status()).toBeLessThan(500);

    expect((await loginMethodEntries()).length).toBe(before);
    const page = await adminCtx.newPage();
    await page.goto('/platform/audit');
    await expect(page.getByRole('heading', { name: 'Audit log', level: 1 })).toBeVisible();
    await expect(page.getByText(`oidc-e2e-bad-${tag}`)).toHaveCount(0);
    await page.close();
  });
});
