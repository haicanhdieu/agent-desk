import { expect, test, type Locator, type Page } from '@playwright/test';
import type { LoginScenario } from '../../src/mocks/msw/loginMethods';
import type { PlatformScenario } from '../../src/mocks/msw/platformScenarios';
import { ORG, SESSION_MOCK_NOW, answerJson, answerRequest, seedLists, seedLoginMethods, seedPlatform } from './mock';

/*
 * The platform Login methods page (spec login-provider-plugins: TC-1.1, TC-1.2, TC-2.1, TC-3.1 to TC-3.3,
 * TC-4.1, TC-4.2, TC-5.1 to TC-5.4, TC-6.1 to TC-6.4, TC-7.1 to TC-7.5, TC-8.3, TC-9.1 to TC-9.3,
 * TC-13.1 to TC-13.3, TC-22.1 to TC-22.4).
 *
 * Every test seeds the login scenario (mock.ts `seedLoginMethods`) before its first goto. `several` lists the fixtures
 * "GitHub" (enabled), "Acme SSO" (enabled, OIDC), "Google Workspace" (disabled) and "Company GitLab" (enabled); `first-run` has no method row.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const PAGE_PATH = '/platform/login-methods';

async function open(
  page: Page,
  scenario: LoginScenario,
  opts: { platform?: PlatformScenario; path?: string } = {},
): Promise<void> {
  await page.clock.install({ time: new Date(SESSION_MOCK_NOW) });
  await seedPlatform(page, opts.platform ?? 'platformAdminOrgs');
  await seedLoginMethods(page, scenario);
  await page.goto(opts.path ?? PAGE_PATH);
}

const heading = (page: Page): Locator => page.getByRole('heading', { name: 'Login methods', level: 1 });
const bodyRows = (page: Page): Locator => page.locator('tbody tr');
const rowOf = (page: Page, name: string): Locator =>
  bodyRows(page).filter({ has: page.getByRole('cell', { name, exact: true }) });
const addButton = (page: Page): Locator => page.getByRole('button', { name: 'Add login method' }).first();
const dialog = (page: Page): Locator => page.getByRole('dialog');
const primary = (page: Page, name: string): Locator => dialog(page).getByRole('button', { name, exact: true });
const callbackOf = (page: Page): Locator => dialog(page).locator('code').filter({ hasText: '/auth/callback/' });

async function loaded(page: Page): Promise<void> {
  await expect(heading(page)).toBeVisible();
}

async function openAdd(page: Page): Promise<void> {
  await loaded(page);
  await addButton(page).click();
  await expect(dialog(page).getByRole('group', { name: 'Login plugin' })).toBeVisible();
}

async function pickPlugin(page: Page, label: string): Promise<void> {
  await dialog(page).getByRole('radio', { name: label }).check({ force: true });
  await primary(page, 'Continue').click();
  await expect(dialog(page).getByRole('heading', { name: 'Before you start' })).toBeVisible();
}

const field = (page: Page, label: string): Locator => dialog(page).getByLabel(label, { exact: true });

async function fillGithub(page: Page, name: string, slug?: string): Promise<void> {
  await field(page, 'Name').fill(name);
  if (slug !== undefined) await field(page, 'Slug').fill(slug);
  await field(page, 'Client ID').fill('Iv1.abcdef');
  await field(page, 'Client secret').fill('s3cret-value');
}

test.describe('BR-1: the Login methods entry in Platform admin', () => {
  test('TC-1.1: the menu lists "Login methods" after "Platform admins" and it opens the page', async ({ page }) => {
    await open(page, 'several', { path: '/platform/orgs' });
    const side = page.getByRole('navigation', { name: 'Platform menu' });
    await expect(side).toBeVisible();

    const names = await side.getByRole('link').allTextContents();
    const labels = names.map((n) => n.trim());
    expect(labels.indexOf('Login methods')).toBeGreaterThan(labels.indexOf('Platform admins'));

    await side.getByRole('link', { name: 'Login methods', exact: true }).click();

    await expect(page).toHaveURL(/\/platform\/login-methods$/);
    await loaded(page);
  });

  test('TC-1.2: an org owner who is not a platform admin sees no "Login methods" entry', async ({ page }) => {
    await open(page, 'several', { platform: 'ownerNoPlatform', path: `/o/${ORG}/projects` });
    await expect(page.getByText('invoicer-api', { exact: true }).first()).toBeVisible();

    await expect(page.getByRole('link', { name: 'Login methods' })).toHaveCount(0);
    await expect(page.getByText('Login methods')).toHaveCount(0);
  });
});

test.describe('BR-2: a person who is not a platform admin is refused', () => {
  test('TC-2.1: the forbidden state shows with "Go to projects" and no method or setting', async ({ page }) => {
    await open(page, 'forbidden', { platform: 'ownerNoPlatform' });

    await expect(page.getByText("You don't have access", { exact: true })).toBeVisible();
    await expect(page.getByText('This area is for platform admins.', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Go to projects' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Login methods' })).toHaveCount(0);
    await expect(page.getByRole('table')).toHaveCount(0);
    await expect(page.getByText('GitHub', { exact: true })).toHaveCount(0);
    await expect(page.getByText('Acme SSO')).toHaveCount(0);
  });
});

test.describe('BR-3: the empty state', () => {
  test('TC-3.1: with no method the page shows "No login methods yet" and an "Add login method" action', async ({
    page,
  }) => {
    await open(page, 'first-run');
    await loaded(page);

    await expect(page.getByRole('heading', { name: 'No login methods yet' })).toBeVisible();
    await expect(addButton(page)).toBeVisible();
    await expect(bodyRows(page)).toHaveCount(0);
  });

  test('TC-3.2: the empty state action opens the add dialog at the plugin step', async ({ page }) => {
    await open(page, 'first-run');
    await loaded(page);

    await page.getByRole('heading', { name: 'No login methods yet' }).waitFor();
    await addButton(page).click();

    await expect(dialog(page).getByRole('group', { name: 'Login plugin' })).toBeVisible();
    await expect(primary(page, 'Continue')).toBeVisible();
  });

  test('TC-3.3: with one method the empty state is not shown and the list shows the method', async ({ page }) => {
    await open(page, 'one');
    await loaded(page);

    await expect(page.getByText('No login methods yet')).toHaveCount(0);
    await expect(bodyRows(page)).toHaveCount(1);
    await expect(rowOf(page, 'GitHub')).toBeVisible();
  });
});

test.describe('BR-4: the list of methods', () => {
  test('TC-4.1: a table with Name, Type, Status, Updated; each row has its status and Edit, Disable or Enable, Remove', async ({
    page,
  }) => {
    await open(page, 'several');
    await loaded(page);

    await expect(page.getByRole('columnheader')).toHaveText(['Name', 'Type', 'Status', 'Updated', 'Actions']);
    const github = rowOf(page, 'GitHub');
    await expect(github).toContainText('Enabled');
    await expect(github.getByRole('button', { name: 'Edit GitHub' })).toBeVisible();
    await expect(github.getByRole('button', { name: 'Disable GitHub' })).toBeVisible();
    await expect(github.getByRole('button', { name: 'Remove GitHub' })).toBeVisible();
    const google = rowOf(page, 'Google Workspace');
    await expect(google).toContainText('Google');
    await expect(google).toContainText('Disabled');
    await expect(google.getByRole('button', { name: 'Edit Google Workspace' })).toBeVisible();
    await expect(google.getByRole('button', { name: 'Enable Google Workspace' })).toBeVisible();
    await expect(google.getByRole('button', { name: 'Remove Google Workspace' })).toBeVisible();
    await expect(rowOf(page, 'Acme SSO')).toContainText('OpenID Connect');
  });

  test('TC-4.2: a method created by first-run setup reads "by first-run setup" in Updated', async ({ page }) => {
    await open(page, 'first-run', { path: '/platform/admins' });
    await expect(page.getByRole('heading', { name: 'Platform admins', level: 1 })).toBeVisible();
    // First-run setup is the only way to a row with no updater: create one through its route, then open the page.
    await page.evaluate(async () => {
      const res = await fetch('/api/login-setup/login-methods', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-setup-code': 'test-setup-code-not-real' },
        body: JSON.stringify({
          pluginId: 'github',
          slug: 'github',
          name: 'First run GitHub',
          config: { clientId: 'Iv1.setup' },
          secrets: { clientSecret: 'setup-secret' },
        }),
      });
      if (!res.ok) throw new Error(`setup create answered ${res.status}`);
    });

    await page
      .getByRole('navigation', { name: 'Platform menu' })
      .getByRole('link', { name: 'Login methods', exact: true })
      .click();

    await loaded(page);
    await expect(rowOf(page, 'First run GitHub').getByRole('cell', { name: /by first-run setup/ })).toBeVisible();
  });
});

test.describe('BR-5: the plugin picker', () => {
  test('TC-5.1: the dialog lists exactly five login plugins and a "Continue" button', async ({ page }) => {
    await open(page, 'several');
    await openAdd(page);

    await expect(dialog(page)).toBeVisible();
    await expect(dialog(page).getByRole('radio')).toHaveCount(5);
    for (const label of ['GitHub', 'GitLab', 'Google', 'Keycloak', 'OpenID Connect']) {
      await expect(dialog(page).getByRole('radio', { name: label })).toBeAttached();
    }
    await expect(primary(page, 'Continue')).toBeVisible();
  });

  test('TC-5.2: while the plugin list loads the dialog shows a loading state', async ({ page }) => {
    await answerRequest(page, { method: 'GET', path: '/api/platform/login-plugins$', times: 1, hold: true });
    await open(page, 'several');
    await loaded(page);
    await addButton(page).click();

    await expect(dialog(page).getByRole('status', { name: 'Loading login plugins' })).toBeVisible();
    await expect(dialog(page).getByRole('radio')).toHaveCount(0);
  });

  test('TC-5.3: a failing plugin list shows the problem and the request id, and Retry reloads it', async ({ page }) => {
    // Three failures cover the first load and Query's two retries; the next request succeeds.
    await seedLists(page, { fail: [{ route: 'platformLoginPlugins.list', times: 3 }] });
    await open(page, 'several');
    await loaded(page);
    await addButton(page).click();

    await expect(dialog(page).getByText('Could not load login plugins')).toBeVisible({ timeout: 15_000 });
    await expect(dialog(page).getByText(/Request ID: \S+/)).toBeVisible();

    await dialog(page).getByRole('button', { name: 'Retry' }).click();

    await expect(dialog(page).getByRole('radio')).toHaveCount(5);
  });

  test('TC-5.4: with no plugins the dialog shows "No login plugins are available."', async ({ page }) => {
    await answerJson(page, [{ path: '/api/platform/login-plugins$', body: [] }]);
    await open(page, 'several');
    await loaded(page);
    await addButton(page).click();

    await expect(dialog(page).getByText('No login plugins are available.')).toBeVisible();
  });
});

test.describe('BR-6: fields, guidance and the callback URL', () => {
  test('TC-6.1: Keycloak shows the steps, the Callback URL with copy, a docs link, Name, Slug and its fields', async ({
    page,
  }) => {
    await open(page, 'several');
    await openAdd(page);
    await pickPlugin(page, 'Keycloak');

    await expect(dialog(page).getByRole('heading', { name: 'Before you start' })).toBeVisible();
    await expect(dialog(page).getByRole('listitem').first()).toBeVisible();
    await expect(callbackOf(page)).toBeVisible();
    await expect(dialog(page).getByRole('button', { name: 'Copy Callback URL' })).toBeVisible();
    await expect(dialog(page).getByRole('link', { name: 'Keycloak OIDC clients' })).toBeVisible();
    for (const label of ['Name', 'Slug', 'Keycloak URL', 'Realm', 'Client ID', 'Client secret']) {
      await expect(field(page, label)).toBeVisible();
    }
  });

  test('TC-6.2: GitHub shows client id and client secret and not the Keycloak fields', async ({ page }) => {
    await open(page, 'several');
    await openAdd(page);
    await pickPlugin(page, 'GitHub');

    await expect(field(page, 'Client ID')).toBeVisible();
    await expect(field(page, 'Client secret')).toBeVisible();
    await expect(dialog(page).getByRole('heading', { name: 'Before you start' })).toBeVisible();
    await expect(field(page, 'Realm')).toHaveCount(0);
    await expect(field(page, 'Keycloak URL')).toHaveCount(0);
  });

  test('TC-6.3: the GitLab base URL field is shown and is not marked required', async ({ page }) => {
    await open(page, 'several');
    await openAdd(page);
    await pickPlugin(page, 'GitLab');

    const url = field(page, 'GitLab URL');
    await expect(url).toBeVisible();
    await expect(url).not.toHaveAttribute('required', /.*/);
    await expect(url).not.toHaveAttribute('aria-required', 'true');
    await expect(field(page, 'Application ID')).toBeVisible();
  });

  test('TC-6.4: "Back" returns to the plugin picker and "Cancel" closes the dialog with the list unchanged', async ({
    page,
  }) => {
    await open(page, 'several');
    await openAdd(page);
    await pickPlugin(page, 'Keycloak');

    await primary(page, 'Back').click();
    await expect(dialog(page).getByRole('group', { name: 'Login plugin' })).toBeVisible();

    await primary(page, 'Continue').click();
    await expect(dialog(page).getByRole('heading', { name: 'Before you start' })).toBeVisible();
    await primary(page, 'Cancel').click();

    await expect(dialog(page)).toHaveCount(0);
    await expect(bodyRows(page)).toHaveCount(4);
  });
});

test.describe('BR-7: a required or invalid field', () => {
  test('TC-7.1: every empty required field names itself, the dialog stays and no row is added', async ({ page }) => {
    await open(page, 'several');
    await openAdd(page);
    await pickPlugin(page, 'GitHub');

    await primary(page, 'Add login method').click();

    await expect(dialog(page).getByText('Name is required.')).toBeVisible();
    await expect(dialog(page).getByText('Client ID is required.')).toBeVisible();
    await expect(dialog(page).getByText('Client secret is required.')).toBeVisible();
    await expect(dialog(page)).toBeVisible();
    await expect(bodyRows(page)).toHaveCount(4);
  });

  test('TC-7.2: only the empty client secret shows its required error and nothing is saved', async ({ page }) => {
    await open(page, 'several');
    await openAdd(page);
    await pickPlugin(page, 'GitHub');
    await field(page, 'Name').fill('Another GitHub');
    await field(page, 'Client ID').fill('Iv1.abcdef');

    await primary(page, 'Add login method').click();

    await expect(dialog(page).getByText('Client secret is required.')).toBeVisible();
    await expect(dialog(page).getByText(/is required\./)).toHaveCount(1);
    await expect(dialog(page)).toBeVisible();
    await expect(bodyRows(page)).toHaveCount(4);
  });

  test('TC-7.3: an http issuer shows an error at the issuer field and nothing is saved', async ({ page }) => {
    await open(page, 'several');
    await openAdd(page);
    await pickPlugin(page, 'OpenID Connect');
    await field(page, 'Name').fill('Insecure SSO');
    await field(page, 'Slug').fill('oidc-insecure');
    await field(page, 'Issuer URL').fill('http://idp.example.com');
    await field(page, 'Client ID').fill('agent-desk');
    await field(page, 'Client secret').fill('s3cret-value');

    await primary(page, 'Add login method').click();

    await expect(field(page, 'Issuer URL')).toHaveAttribute('aria-invalid', 'true');
    await expect(dialog(page)).toBeVisible();
    await expect(bodyRows(page)).toHaveCount(4);
  });

  test('TC-7.4: a GitHub slug that is not "github" or "github-..." shows an error at Slug and nothing is saved', async ({
    page,
  }) => {
    await open(page, 'several');
    await openAdd(page);
    await pickPlugin(page, 'GitHub');
    await fillGithub(page, 'Odd slug GitHub', 'gitlab-x');

    await primary(page, 'Add login method').click();

    await expect(field(page, 'Slug')).toHaveAttribute('aria-invalid', 'true');
    await expect(dialog(page)).toBeVisible();
    await expect(bodyRows(page)).toHaveCount(4);
  });

  test('TC-7.5: the slug "github-staging" is accepted: the dialog closes and the row appears', async ({ page }) => {
    await open(page, 'several');
    await openAdd(page);
    await pickPlugin(page, 'GitHub');
    await fillGithub(page, 'GitHub staging', 'github-staging');

    await primary(page, 'Add login method').click();

    await expect(dialog(page)).toHaveCount(0);
    await expect(rowOf(page, 'GitHub staging')).toBeVisible();
    await expect(bodyRows(page)).toHaveCount(5);
  });
});

test.describe('BR-8: a saved method appears enabled', () => {
  test('TC-8.3: a valid GitHub method appears as Enabled in the list', async ({ page }) => {
    await open(page, 'first-run');
    await loaded(page);
    await addButton(page).click();
    await pickPlugin(page, 'GitHub');
    await fillGithub(page, 'Company GitHub');

    await primary(page, 'Add login method').click();

    await expect(dialog(page)).toHaveCount(0);
    await expect(rowOf(page, 'Company GitHub')).toContainText('Enabled');
    await expect(page.getByText('No login methods yet')).toHaveCount(0);
  });
});

test.describe('BR-9: a blank secret keeps, a new one replaces', () => {
  test('TC-9.1: renaming with the secret untouched keeps it stored', async ({ page }) => {
    await open(page, 'several');
    await loaded(page);
    await rowOf(page, 'GitHub').getByRole('button', { name: 'Edit GitHub' }).click();
    await field(page, 'Name').fill('GitHub 2');

    await primary(page, 'Save changes').click();

    await expect(dialog(page)).toHaveCount(0);
    await expect(rowOf(page, 'GitHub 2')).toBeVisible();

    await rowOf(page, 'GitHub 2').getByRole('button', { name: 'Edit GitHub 2' }).click();
    await expect(dialog(page).getByText('Stored', { exact: true })).toBeVisible();
    await expect(dialog(page).getByRole('button', { name: 'Replace Client secret' })).toBeVisible();
  });

  test('TC-9.2: replacing the secret saves and the secret still shows "Stored" with no value', async ({ page }) => {
    await open(page, 'several');
    await loaded(page);
    await rowOf(page, 'GitHub').getByRole('button', { name: 'Edit GitHub' }).click();
    await dialog(page).getByRole('button', { name: 'Replace Client secret' }).click();
    await field(page, 'Client secret').fill('brand-new-secret');

    await primary(page, 'Save changes').click();

    await expect(dialog(page)).toHaveCount(0);
    await rowOf(page, 'GitHub').getByRole('button', { name: 'Edit GitHub' }).click();
    await expect(dialog(page).getByText('Stored', { exact: true })).toBeVisible();
    await expect(page.getByText('brand-new-secret')).toHaveCount(0);
    await expect(dialog(page).locator('input[value="brand-new-secret"]')).toHaveCount(0);
  });

  test('TC-9.3: the Slug is read-only with "Set when the method was created. It cannot change."', async ({ page }) => {
    await open(page, 'several');
    await loaded(page);
    await rowOf(page, 'GitHub').getByRole('button', { name: 'Edit GitHub' }).click();

    await expect(field(page, 'Slug')).toHaveAttribute('readonly', '');
    await expect(dialog(page).getByText('Set when the method was created. It cannot change.')).toBeVisible();
  });
});

test.describe('BR-13: a name that is taken', () => {
  test('TC-13.1: adding a GitLab method named like an existing one shows the conflict and no new row', async ({
    page,
  }) => {
    await open(page, 'several');
    await openAdd(page);
    await pickPlugin(page, 'GitLab');
    await field(page, 'Name').fill('GitHub');
    await field(page, 'Slug').fill('gitlab-corp');
    await field(page, 'Application ID').fill('app-id');
    await field(page, 'Secret').fill('s3cret-value');

    await primary(page, 'Add login method').click();

    await expect(dialog(page).getByText('A login method with this name already exists.')).toBeVisible();
    await expect(dialog(page)).toBeVisible();
    await expect(bodyRows(page)).toHaveCount(4);
  });

  test('TC-13.2: a slug already in use shows a conflict error in the dialog and no new row', async ({ page }) => {
    await open(page, 'several');
    await openAdd(page);
    await pickPlugin(page, 'GitHub');
    await fillGithub(page, 'Brand new name', 'github');

    await primary(page, 'Add login method').click();

    await expect(field(page, 'Slug')).toHaveAttribute('aria-invalid', 'true');
    await expect(dialog(page)).toBeVisible();
    await expect(bodyRows(page)).toHaveCount(4);
  });

  test('TC-13.3: a name that only starts like an existing one is saved', async ({ page }) => {
    await open(page, 'several');
    await openAdd(page);
    await pickPlugin(page, 'GitHub');
    await fillGithub(page, 'GitHub 2', 'github-two');

    await primary(page, 'Add login method').click();

    await expect(dialog(page)).toHaveCount(0);
    await expect(rowOf(page, 'GitHub 2')).toBeVisible();
  });
});

test.describe('BR-22: guidance and the redirect URL', () => {
  test('TC-22.1: GitHub with slug "github" shows numbered steps, a Callback URL ending /auth/callback/github and a docs link in a new tab', async ({
    page,
  }) => {
    await open(page, 'several');
    await openAdd(page);
    await pickPlugin(page, 'GitHub');

    await expect(dialog(page).getByRole('listitem').first()).toBeVisible();
    await expect(callbackOf(page)).toHaveText(/\/auth\/callback\/github$/);
    const docs = dialog(page).getByRole('link', { name: 'Creating an OAuth app' });
    await expect(docs).toHaveAttribute('target', '_blank');
  });

  test('TC-22.2: changing the Slug to "github-staging" makes the Callback URL follow it', async ({ page }) => {
    await open(page, 'several');
    await openAdd(page);
    await pickPlugin(page, 'GitHub');

    await field(page, 'Slug').fill('github-staging');

    await expect(callbackOf(page)).toHaveText(/\/auth\/callback\/github-staging$/);
  });

  test('TC-22.3: editing "GitHub" shows the same guidance and a Callback URL ending /auth/callback/github', async ({
    page,
  }) => {
    await open(page, 'several');
    await loaded(page);
    await rowOf(page, 'GitHub').getByRole('button', { name: 'Edit GitHub' }).click();

    await expect(dialog(page).getByRole('heading', { name: 'Before you start' })).toBeVisible();
    await expect(dialog(page).getByRole('listitem').first()).toBeVisible();
    await expect(callbackOf(page)).toHaveText(/\/auth\/callback\/github$/);
  });

  for (const [label, slug] of [
    ['GitLab', 'gitlab'],
    ['Google', 'google'],
    ['Keycloak', 'keycloak'],
    ['OpenID Connect', 'oidc'],
  ] as const) {
    test(`TC-22.4: ${label} shows its own steps and a Callback URL ending /auth/callback/<slug>`, async ({ page }) => {
      await open(page, 'several');
      await openAdd(page);
      await pickPlugin(page, label);

      await expect(dialog(page).getByRole('listitem').first()).toBeVisible();
      await expect(callbackOf(page)).toHaveText(new RegExp(`/auth/callback/${slug}$`));
    });
  }
});

/** A brand logo is an inline svg with drawn paths; a monogram fallback is a letter in a span with no svg. */
async function expectBrandSvg(container: Locator): Promise<void> {
  const svg = container.locator('svg');
  await expect(svg).toHaveCount(1);
  await expect(svg).toBeVisible();
  await expect(svg.locator('path').first()).toHaveAttribute('d', /\S/);
}

test.describe('BR-90: the real provider logos', () => {
  test('TC-90.1: each method row on the Login methods page shows its provider brand svg', async ({ page }) => {
    await open(page, 'several');
    await loaded(page);

    for (const name of ['GitHub', 'Company GitLab', 'Google Workspace', 'Acme SSO']) {
      // The Name cell holds the provider mark; the Status cell has its own Enabled/Disabled svg.
      await expectBrandSvg(rowOf(page, name).getByRole('cell', { name, exact: true }));
    }
  });

  test('TC-90.2: the plugin selector shows a brand svg for github, gitlab, google, keycloak and oidc', async ({
    page,
  }) => {
    await open(page, 'several');
    await openAdd(page);

    for (const label of ['GitHub', 'GitLab', 'Google', 'Keycloak', 'OpenID Connect']) {
      const radio = dialog(page).getByRole('radio', { name: label });
      await expectBrandSvg(radio.locator('xpath=ancestor::label[1]'));
    }
  });
});
