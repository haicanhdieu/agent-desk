import { expect, request, test, type APIRequestContext } from '@playwright/test';
import { API, asPlatformAdmin, listLoginMethods, ok, postLoginSetup } from './helpers';

/**
 * First-run setup is closed once a login method exists (BR-28). The stack is seeded with enabled dev methods, so the
 * open path (no method at all, the code from the API log) is not run here: the API integration test and the mock
 * e2e prove it. Every case here leaves the seeded methods as it found them.
 */
test.describe.configure({ mode: 'serial' });

let pa: APIRequestContext;
/** The methods this spec switched off, to put back. */
const switchedOff: string[] = [];

test.beforeAll(async () => {
  pa = await asPlatformAdmin();
});

test.afterAll(async () => {
  try {
    for (const id of switchedOff) {
      await pa.patch(`/api/platform/login-methods/${id}`, { data: { enabled: true } });
    }
  } finally {
    await pa?.dispose();
  }
});

test.describe('BR-28: setup is closed once any method row exists', () => {
  test('TC-28.1: the login page of a seeded stack shows the method buttons and no setup entry', async ({ page }) => {
    await page.goto('/sign-in');

    await expect(page.getByRole('button', { name: /^Sign in with / }).first()).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Set up how people sign in' })).toHaveCount(0);
    await expect(page.getByLabel('Setup code')).toHaveCount(0);
  });

  test('TC-28.2: the setup API answers 404 for any code and creates no method', async () => {
    const before = (await listLoginMethods(pa)).length;
    const anonymous = await request.newContext({ baseURL: API });
    try {
      const res = await postLoginSetup(anonymous, 'any-code-at-all');
      expect(res.status(), await res.text()).toBe(404);
    } finally {
      await anonymous.dispose();
    }

    const after = await listLoginMethods(pa);
    expect(after.length, 'no method was created').toBe(before);
    expect(after.some((m) => m.slug === 'oidc-e2e-setup')).toBe(false);
  });

  test('TC-28.3: with every method disabled the setup API still answers 404 and the login page shows the no-method message', async ({
    page,
  }) => {
    for (const m of await listLoginMethods(pa)) {
      if (!m.enabled) continue;
      await ok(await pa.patch(`/api/platform/login-methods/${m.id}`, { data: { enabled: false } }), 200, 'disable');
      switchedOff.push(m.id);
    }
    const anonymous = await request.newContext({ baseURL: API });
    try {
      const plugins = await anonymous.get('/api/login-setup/login-plugins', {
        headers: { 'x-setup-code': 'any-code' },
      });
      expect(plugins.status(), await plugins.text()).toBe(404);
    } finally {
      await anonymous.dispose();
    }

    await page.goto('/sign-in');
    await expect(page.getByText('No sign-in method is set up. Ask a platform admin.')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Set up how people sign in' })).toHaveCount(0);
    await expect(page.getByLabel('Setup code')).toHaveCount(0);
  });
});
