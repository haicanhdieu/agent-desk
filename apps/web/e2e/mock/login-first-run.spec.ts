import { expect, test, type Page } from '@playwright/test';
import { answerJson, holdReads, release, seedLoginMethods, setRead, startSignedOut } from './mock';

/*
 * First-run setup on the sign-in page, on the mocked API (ADR-0103). Scenario `first-run` has no login method row, so
 * `GET /api/auth-methods` answers `setupRequired`; the setup routes need the code `test-setup-code-not-real` in the
 * `x-setup-code` header (src/mocks/msw/loginMethods.ts MOCK_SETUP_CODE). The mock store lives in page memory and a reload
 * starts from the scenario again, except that the method first-run setup created is kept in sessionStorage, so reopening
 * the page after a success finds it.
 */
test.describe.configure({ timeout: 60_000 });

const CODE = 'test-setup-code-not-real';
const heading = (page: Page) => page.getByRole('heading', { name: 'Set up how people sign in', level: 1 });
const codeField = (page: Page) => page.getByLabel('Setup code');
const signInButtons = (page: Page) => page.getByRole('button', { name: /^Sign in with / });

async function openFirstRun(page: Page): Promise<void> {
  await startSignedOut(page);
  await seedLoginMethods(page, 'first-run');
  await page.goto('/sign-in');
  await expect(heading(page)).toBeVisible();
}

async function enterCode(page: Page, code: string): Promise<void> {
  await codeField(page).fill(code);
  await page.getByRole('button', { name: 'Continue' }).click();
}

/** The code step passed: the plugin picker shows. */
async function passCode(page: Page): Promise<void> {
  await enterCode(page, CODE);
  await expect(page.getByRole('radio', { name: 'GitHub' })).toBeVisible();
}

/** The fields of the GitHub plugin are shown. */
async function pickGitHub(page: Page): Promise<void> {
  await page.getByRole('radio', { name: 'GitHub' }).check();
  await page.getByRole('button', { name: 'Continue' }).click();
  await expect(page.getByLabel('Client ID')).toBeVisible();
}

async function fillGitHub(
  page: Page,
  values: { name?: string; clientId?: string; clientSecret?: string },
): Promise<void> {
  if (values.name !== undefined) await page.getByLabel('Name', { exact: true }).fill(values.name);
  if (values.clientId !== undefined) await page.getByLabel('Client ID').fill(values.clientId);
  if (values.clientSecret !== undefined) await page.getByLabel('Client secret').fill(values.clientSecret);
}

interface MethodsAnswer {
  setupRequired: boolean;
  methods: Array<{ id: string; name: string }>;
}

/**
 * What the sign-in page reads when it is opened again: the public methods answer. The mock store lives in page memory,
 * so a reload would reset it to the scenario (and a signed-out navigation keeps this same mounted page); the answer is
 * read from the page, through the same mocked route the page uses.
 */
async function readMethods(page: Page): Promise<MethodsAnswer> {
  return page.evaluate(async () => {
    const res = await fetch('/api/auth-methods');
    return (await res.json()) as MethodsAnswer;
  });
}

interface SetupAnswer {
  status: number;
  title: string | undefined;
}

/** A setup call with the code, as a second operator would send it: the HTTP status and the problem title. */
async function setupAnswer(page: Page, method: 'GET' | 'POST'): Promise<SetupAnswer> {
  return page.evaluate(
    async ([verb, code]) => {
      const res = await fetch(verb === 'GET' ? '/api/login-setup/login-plugins' : '/api/login-setup/login-methods', {
        method: verb,
        headers: { 'x-setup-code': code, 'content-type': 'application/json' },
        ...(verb === 'POST' && {
          body: JSON.stringify({
            pluginId: 'github',
            slug: 'github-second',
            name: 'Second GitHub',
            config: { clientId: 'Iv1.second' },
            secrets: { clientSecret: 'second-secret' },
          }),
        }),
      });
      const body = (await res.json().catch(() => ({}))) as { title?: string };
      return { status: res.status, title: body.title };
    },
    [method, CODE] as const,
  );
}

async function createFirstGitHub(page: Page): Promise<void> {
  await passCode(page);
  await pickGitHub(page);
  await fillGitHub(page, { name: 'First GitHub', clientId: 'Iv1.first', clientSecret: 'first-secret' });
  await page.getByRole('button', { name: 'Add login method' }).click();
  await expect(page.getByText('Sign-in is ready')).toBeVisible();
}

test.describe('BR-26: the setup entry', () => {
  test('TC-26.1: with no method row the page asks for the setup code, with the commands in its help and no method buttons', async ({
    page,
  }) => {
    await openFirstRun(page);
    await expect(
      page.getByText('No sign-in method exists yet. Create the first one with the setup code from your operator.'),
    ).toBeVisible();
    await expect(codeField(page)).toBeVisible();
    const help = page.getByRole('main');
    await expect(help).toContainText(
      "kubectl -n agentdesk get secret platform-login-setup-code -o jsonpath='{.data.value}' | base64 -d",
    );
    await expect(help).toContainText('node -p');
    await expect(help).toContainText('platform-login-setup-code.json');
    await expect(signInButtons(page)).toHaveCount(0);
  });

  test('TC-26.2: a right code shows "Checking…" while it runs, then the five plugins', async ({ page }) => {
    await startSignedOut(page);
    await seedLoginMethods(page, 'first-run');
    await holdReads(page, { loginSetupPlugins: 'hold' });
    await page.goto('/sign-in');
    await expect(heading(page)).toBeVisible();
    await enterCode(page, CODE);
    await expect(page.getByRole('button', { name: 'Checking…' })).toBeVisible();
    await release(page, 'loginSetupPlugins');
    for (const name of ['GitHub', 'GitLab', 'Google', 'Keycloak', 'OpenID Connect']) {
      await expect(page.getByRole('radio', { name })).toBeVisible();
    }
    await expect(page.getByRole('radio')).toHaveCount(5);
  });

  test('TC-26.3: picking GitHub shows the guidance, the callback URL and the GitHub fields, with Back to the picker', async ({
    page,
  }) => {
    await openFirstRun(page);
    await passCode(page);
    await pickGitHub(page);
    await expect(page.getByText('Open Developer settings, OAuth Apps, New OAuth App at GitHub.')).toBeVisible();
    await expect(page.getByText(/\/auth\/callback\/github$/)).toBeVisible();
    await expect(page.getByLabel('Client secret')).toBeVisible();
    await page.getByRole('button', { name: 'Back', exact: true }).click();
    await expect(page.getByRole('radio', { name: 'GitHub' })).toBeVisible();
    await expect(page.getByRole('radio')).toHaveCount(5);
  });

  test('TC-26.4: with methods present there is no setup entry or setup code field', async ({ page }) => {
    await startSignedOut(page);
    await seedLoginMethods(page, 'several');
    await page.goto('/sign-in');
    await expect(page.getByRole('button', { name: 'Sign in with GitHub', exact: true })).toBeVisible();
    await expect(codeField(page)).toHaveCount(0);
    await expect(heading(page)).toHaveCount(0);
  });

  test('TC-26.5: a failed plugin list shows an error with Retry, and Retry reloads the list', async ({ page }) => {
    await startSignedOut(page);
    await seedLoginMethods(page, 'first-run');
    await holdReads(page, { loginSetupPlugins: 'fail' });
    await page.goto('/sign-in');
    await expect(heading(page)).toBeVisible();
    await enterCode(page, CODE);
    await expect(page.getByText('Could not load login plugins')).toBeVisible();
    await setRead(page, 'loginSetupPlugins');
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByRole('radio', { name: 'GitHub' })).toBeVisible();
    await expect(page.getByText('Could not load login plugins')).toHaveCount(0);
  });

  test('TC-26.5: with no login plugin at all the panel says "No login plugins are available."', async ({ page }) => {
    await startSignedOut(page);
    await seedLoginMethods(page, 'first-run');
    await answerJson(page, [{ path: '/api/login-setup/login-plugins$', body: [] }]);
    await page.goto('/sign-in');
    await expect(heading(page)).toBeVisible();
    await enterCode(page, CODE);
    await expect(page.getByText('No login plugins are available.')).toBeVisible();
    await expect(page.getByRole('radio')).toHaveCount(0);
  });
});

test.describe('BR-27: setup creates the first method', () => {
  test('TC-27.1: filling the GitHub fields and adding shows "Sign-in is ready" with a primary button for the method', async ({
    page,
  }) => {
    await openFirstRun(page);
    await passCode(page);
    await pickGitHub(page);
    await fillGitHub(page, { name: 'First GitHub', clientId: 'Iv1.first', clientSecret: 'first-secret' });
    await page.getByRole('button', { name: 'Add login method' }).click();
    await expect(page.getByText('Sign-in is ready')).toBeVisible();
    await expect(page.getByText('Sign in with an invited or platform admin email.')).toBeVisible();
    const signInButton = page.getByRole('button', { name: 'Sign in with First GitHub', exact: true });
    await expect(signInButton).toBeVisible();
    await expect(signInButton).toHaveClass(/primary/);
  });

  test('TC-27.2: the sign-in page then reads one enabled method and no setup entry', async ({ page }) => {
    await openFirstRun(page);
    await createFirstGitHub(page);
    expect(await readMethods(page)).toEqual({
      setupRequired: false,
      methods: [expect.objectContaining({ name: 'First GitHub' })],
    });
    await expect(page.getByRole('button', { name: 'Sign in with First GitHub', exact: true })).toBeVisible();
    await expect(codeField(page)).toHaveCount(0);
  });
});

test.describe('BR-28: setup closed once any row exists', () => {
  test('TC-28.4: a 404 on the setup read shows "Setup is closed." and the page reads the methods again', async ({
    page,
  }) => {
    await openFirstRun(page);
    await codeField(page).fill(CODE);
    // A method now exists (another operator finished setup): the mock store, which lives in this page, answers 404.
    expect(await setupAnswer(page, 'POST')).toEqual(expect.objectContaining({ status: 201 }));
    const reread = page.waitForRequest((r) => new URL(r.url()).pathname === '/api/auth-methods');
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByText('Setup is closed.')).toBeVisible();
    await expect(page.getByText('Sign in, or ask a platform admin.')).toBeVisible();
    await reread;
    await expect(page.getByRole('button', { name: 'Sign in with Second GitHub', exact: true })).toBeVisible();
    await expect(codeField(page)).toHaveCount(0);
  });
});

test.describe('BR-29: an invalid field in setup', () => {
  test('TC-29.1: an empty Client ID shows "Client ID is required." and nothing is created', async ({ page }) => {
    await openFirstRun(page);
    await passCode(page);
    await pickGitHub(page);
    await fillGitHub(page, { name: 'First GitHub', clientSecret: 'first-secret' });
    await page.getByRole('button', { name: 'Add login method' }).click();
    await expect(page.getByText('Client ID is required.')).toBeVisible();
    await expect(page.getByText('Sign-in is ready')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Add login method' })).toBeVisible();
    await expect(heading(page)).toBeVisible();
  });

  test('TC-29.2: after fixing the field, adding again succeeds without the code again', async ({ page }) => {
    await openFirstRun(page);
    await passCode(page);
    await pickGitHub(page);
    await fillGitHub(page, { name: 'First GitHub', clientSecret: 'first-secret' });
    await page.getByRole('button', { name: 'Add login method' }).click();
    await expect(page.getByText('Client ID is required.')).toBeVisible();
    await fillGitHub(page, { clientId: 'Iv1.first' });
    await page.getByRole('button', { name: 'Add login method' }).click();
    await expect(page.getByText('Sign-in is ready')).toBeVisible();
    await expect(codeField(page)).toHaveCount(0);
  });

  test('TC-29.3: an OIDC issuer the server refuses shows an error on the issuer field and nothing is created', async ({
    page,
  }) => {
    await openFirstRun(page);
    await passCode(page);
    await page.getByRole('radio', { name: 'OpenID Connect' }).check();
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('Name', { exact: true }).fill('Acme OIDC');
    await page.getByLabel('Issuer URL').fill('http://idp.example.com');
    await page.getByLabel('Client ID').fill('agent-desk');
    await page.getByLabel('Client secret').fill('oidc-secret');
    await page.getByRole('button', { name: 'Add login method' }).click();
    await expect(page.getByLabel('Issuer URL')).toHaveAttribute('aria-invalid', 'true');
    await expect(page.getByText('Sign-in is ready')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Add login method' })).toBeVisible();
  });
});

test.describe('BR-30: a missing or wrong setup code', () => {
  test('TC-30.1: a wrong code shows "That setup code is not right." and reveals no plugin', async ({ page }) => {
    await openFirstRun(page);
    await enterCode(page, 'wrong-code');
    await expect(page.getByText('That setup code is not right.')).toBeVisible();
    await expect(page.getByRole('radio')).toHaveCount(0);
    for (const name of ['GitHub', 'GitLab', 'Keycloak', 'OpenID Connect']) {
      await expect(page.getByText(name, { exact: true })).toHaveCount(0);
    }
  });

  test('TC-30.2: an empty code is refused the same way and reveals nothing', async ({ page }) => {
    await openFirstRun(page);
    await page.getByRole('button', { name: 'Continue' }).click();
    await expect(page.getByText('That setup code is not right.')).toBeVisible();
    await expect(page.getByRole('radio')).toHaveCount(0);
  });

  test('TC-30.3: after a wrong try the right code shows the picker', async ({ page }) => {
    await openFirstRun(page);
    await enterCode(page, 'wrong-code');
    await expect(page.getByText('That setup code is not right.')).toBeVisible();
    await enterCode(page, CODE);
    await expect(page.getByRole('radio', { name: 'GitHub' })).toBeVisible();
    await expect(page.getByRole('radio')).toHaveCount(5);
  });

  test('TC-30.4: after reloading the page following a wrong code the field is empty, and the code is in no URL or storage', async ({
    page,
  }) => {
    await openFirstRun(page);
    await enterCode(page, 'wrong-code');
    await expect(page.getByText('That setup code is not right.')).toBeVisible();
    expect(page.url()).not.toContain('wrong-code');
    await page.reload();
    await expect(heading(page)).toBeVisible();
    await expect(codeField(page)).toHaveValue('');
    const stored = await page.evaluate(
      () => JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage }),
    );
    expect(stored).not.toContain('wrong-code');
  });
});

test.describe('BR-33: the code stops working after success', () => {
  test('TC-33.1: after a success a setup call is answered closed (404), no setup entry shows and no second method appears', async ({
    page,
  }) => {
    await openFirstRun(page);
    await createFirstGitHub(page);
    // Reopen the login page: the app mounts afresh (the mock keeps the method setup created) and reads the methods.
    await page.reload();
    await expect(page.getByText('Sign-in is ready')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Sign in with First GitHub', exact: true })).toBeVisible();
    await expect(codeField(page)).toHaveCount(0);
    await expect(heading(page)).toHaveCount(0);
    await expect(signInButtons(page)).toHaveCount(1);
    // Trying the setup again with the code: closed (404, the bare "Not Found" title the real API answers), and no second method appears.
    for (const verb of ['GET', 'POST'] as const) {
      expect(await setupAnswer(page, verb)).toEqual({ status: 404, title: 'Not Found' });
    }
    const answer = await readMethods(page);
    expect(answer.setupRequired).toBe(false);
    expect(answer.methods).toHaveLength(1);
  });

  test('TC-33.2: after a success exactly one button shows, for the created method', async ({ page }) => {
    await openFirstRun(page);
    await createFirstGitHub(page);
    await expect(signInButtons(page)).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Sign in with First GitHub', exact: true })).toBeEnabled();
    const answer = await readMethods(page);
    expect(answer.methods.map((m) => m.name)).toEqual(['First GitHub']);
  });
});
