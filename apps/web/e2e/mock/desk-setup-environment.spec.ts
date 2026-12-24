import { expect, test, type Locator, type Page } from '@playwright/test';
import { ids } from '../../src/mocks/dto/ids';
import type { OnboardingScenario } from '../../src/mocks/msw/onboardingScenarios';
import { answerJson, seedOnboarding } from './mock';

/*
 * Workspace setup, Environment tab (issue 176), mock side: who can open it, the empty states, the copy that tells
 * what a change reaches, and the read-only state. Each test seeds its scenario before the first goto (the mock store
 * reseeds on each page load), so none reloads: they move between tabs by click. The org is Acme; invoicer-api (P1)
 * has 3 variables and 2 secrets, invoicer-web (P2) has none.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const P1 = ids.project.invoicerApi;
const P2 = ids.project.invoicerWeb;
const ENV = `/o/acme/p/${P1}/desk/runners?tab=environment`;

const forbidden = (page: Page) => page.getByRole('heading', { name: "You don't have access" });
const vars = (page: Page) => page.getByRole('region', { name: 'Environment variables' });
const secrets = (page: Page) => page.getByRole('region', { name: 'Secrets' });
const READ_ONLY = 'You can see these but not change them.';
const VAR_EMPTY = 'No environment variables yet. Add one to pass a setting to every run.';
const SECRET_EMPTY = 'No secrets yet. Add one for the tokens and passwords your setup or agent needs.';

async function open(page: Page, scenario: OnboardingScenario, path: string) {
  await seedOnboarding(page, scenario);
  await page.goto(path);
}

test.describe('BR-1: a member or viewer sees Forbidden and no entry', () => {
  test('BR-1: TC-1.1: a member opening the Environment tab sees Forbidden, no tab strip, no names or values', async ({
    page,
  }) => {
    await open(page, 'member', ENV);
    await expect(forbidden(page)).toBeVisible();
    await expect(page.getByRole('tablist')).toHaveCount(0);
    await expect(page.getByRole('tab')).toHaveCount(0);
    for (const text of [
      'DB_HOST',
      'LOG_LEVEL',
      'REGION',
      'NPM_TOKEN',
      'SENTRY_DSN',
      'db.internal.example.com',
      'eu-west-1',
    ]) {
      await expect(page.getByText(text)).toHaveCount(0);
    }
  });

  test('BR-1: TC-1.2: a viewer opening the Environment tab sees Forbidden with no names or values', async ({
    page,
  }) => {
    await open(page, 'viewer', ENV);
    await expect(forbidden(page)).toBeVisible();
    for (const text of [
      'DB_HOST',
      'LOG_LEVEL',
      'REGION',
      'NPM_TOKEN',
      'SENTRY_DSN',
      'db.internal.example.com',
      'eu-west-1',
    ]) {
      await expect(page.getByText(text)).toHaveCount(0);
    }
  });

  test('BR-1: TC-1.3: a member opening the setup page without a tab sees Forbidden', async ({ page }) => {
    await open(page, 'member', `/o/acme/p/${P1}/desk/runners?tab=script`);
    await expect(forbidden(page)).toBeVisible();
    await expect(page.getByRole('tab')).toHaveCount(0);
  });
});

test.describe('BR-3: an owner or admin sees both lists with write controls', () => {
  async function expectWriteControls(page: Page) {
    await expect(vars(page).getByRole('heading', { name: 'Environment variables' })).toBeVisible();
    await expect(vars(page).getByRole('button', { name: 'Add variable' })).toBeVisible();
    for (const name of ['DB_HOST', 'LOG_LEVEL', 'REGION']) {
      await expect(vars(page).getByRole('button', { name: `Edit ${name}` })).toBeVisible();
      await expect(vars(page).getByRole('button', { name: `Remove ${name}` })).toBeVisible();
    }
    await expect(secrets(page).getByRole('heading', { name: 'Secrets' })).toBeVisible();
    await expect(secrets(page).getByRole('button', { name: 'Add secret' })).toBeVisible();
    for (const name of ['NPM_TOKEN', 'SENTRY_DSN']) {
      await expect(secrets(page).getByRole('button', { name: `Edit ${name}` })).toBeVisible();
      await expect(secrets(page).getByRole('button', { name: `Remove ${name}` })).toBeVisible();
    }
  }

  test('BR-3: TC-3.1: the owner presses the Environment tab and sees both lists with Add, Edit, Replace and Remove', async ({
    page,
  }) => {
    await open(page, 'owner', `/o/acme/p/${P1}/desk/runners?tab=script`);
    await page.getByRole('tab', { name: 'Environment' }).click();
    await expect(page).toHaveURL(/\?tab=environment/);
    await expectWriteControls(page);
  });

  test('BR-3: TC-3.2: an org admin opening the Environment tab sees the same lists and controls', async ({ page }) => {
    await open(page, 'orgAdmin', ENV);
    await expectWriteControls(page);
  });

  test('BR-3: TC-3.3: the owner sees no read-only note', async ({ page }) => {
    await open(page, 'owner', ENV);
    await expect(vars(page).getByRole('button', { name: 'Add variable' })).toBeVisible();
    await expect(page.getByText(READ_ONLY)).toHaveCount(0);
  });
});

test.describe('BR-5: empty states', () => {
  test('BR-5: TC-5.1: a project with no entries shows both empty states with Add buttons and no count', async ({
    page,
  }) => {
    await open(page, 'owner', `/o/acme/p/${P2}/desk/runners?tab=environment`);
    await expect(vars(page).getByText(VAR_EMPTY)).toBeVisible();
    await expect(vars(page).getByRole('button', { name: 'Add variable' })).toBeVisible();
    await expect(secrets(page).getByText(SECRET_EMPTY)).toBeVisible();
    await expect(secrets(page).getByRole('button', { name: 'Add secret' })).toBeVisible();
    await expect(vars(page).getByText(/^\d+ variables?$/)).toHaveCount(0);
    await expect(secrets(page).getByText(/^\d+ secrets?$/)).toHaveCount(0);
  });

  test('BR-5: TC-5.2: a project with entries shows neither empty text', async ({ page }) => {
    await open(page, 'owner', ENV);
    await expect(vars(page).getByText('DB_HOST', { exact: true })).toBeVisible();
    await expect(page.getByText(VAR_EMPTY)).toHaveCount(0);
    await expect(page.getByText(SECRET_EMPTY)).toHaveCount(0);
  });

  test('BR-5: TC-5.3: adding DB_HOST removes the variables empty text and keeps the secrets one', async ({ page }) => {
    await open(page, 'owner', `/o/acme/p/${P2}/desk/runners?tab=environment`);
    await expect(vars(page).getByText(VAR_EMPTY)).toBeVisible();
    await vars(page).getByRole('button', { name: 'Add variable' }).click();
    await vars(page).getByRole('textbox', { name: 'Name' }).fill('DB_HOST');
    await vars(page).getByRole('textbox', { name: 'Value' }).fill('db');
    await vars(page).getByRole('group', { name: 'Add variable' }).getByRole('button', { name: 'Add variable' }).click();
    await expect(vars(page).getByText('DB_HOST', { exact: true })).toBeVisible();
    await expect(vars(page).getByText(VAR_EMPTY)).toHaveCount(0);
    await expect(secrets(page).getByText(SECRET_EMPTY)).toBeVisible();
  });
});

test.describe('BR-20: the tab says what a change reaches', () => {
  test('BR-20: TC-20.1: the intro says a running run keeps its old values and no restart control is on the page', async ({
    page,
  }) => {
    await open(page, 'owner', ENV);
    await expect(
      page.getByText(
        'Every run and setup test on this runner gets these as environment variables. Runs and tests that start after you save use the new values. A running run keeps its old ones: stop its session and resume it to pick up the change.',
      ),
    ).toBeVisible();
    await expect(page.getByText('A running run keeps its old ones')).toBeVisible();
    await expect(page.getByRole('button', { name: /restart/i })).toHaveCount(0);
  });

  test('BR-20: TC-20.2: removing DB_HOST asks with the text about runs that start after and running runs', async ({
    page,
  }) => {
    await open(page, 'owner', ENV);
    await page.getByRole('button', { name: 'Remove DB_HOST' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByText('Runs that start after this do not get it. Running runs keep it.')).toBeVisible();
  });
});

test.describe('BR-24: plain values and the script hint', () => {
  test('BR-24: TC-24.1: the variables group says plain values are shown and not hidden in logs', async ({ page }) => {
    await open(page, 'owner', ENV);
    await expect(
      vars(page).getByText(
        'Plain values are shown in full and are not hidden in logs. Put anything sensitive in Secrets.',
      ),
    ).toBeVisible();
  });

  test('BR-24: TC-24.2: the Setup script tab points secrets to the Environment tab', async ({ page }) => {
    await open(page, 'owner', `/o/acme/p/${P1}/desk/runners?tab=script`);
    await expect(
      page.getByText(
        "Don't put passwords or tokens here. Add them as secrets on the Environment tab. Runs that start after you save use the new version; running runs keep theirs.",
      ),
    ).toBeVisible();
  });
});

test.describe('BR-29: a role that reads setup but cannot change it', () => {
  test('BR-29: TC-29.1: the setup reader sees both lists, secrets without values, and the read-only note', async ({
    page,
  }) => {
    await open(page, 'setupReader', ENV);
    await expect(page.getByText(READ_ONLY)).toBeVisible();
    for (const [name, value] of [
      ['DB_HOST', 'db.internal.example.com'],
      ['LOG_LEVEL', 'info'],
      ['REGION', 'eu-west-1'],
    ]) {
      await expect(vars(page).getByText(name, { exact: true })).toBeVisible();
      await expect(vars(page).getByText(value, { exact: true })).toBeVisible();
    }
    for (const name of ['NPM_TOKEN', 'SENTRY_DSN']) {
      await expect(secrets(page).getByText(name, { exact: true })).toBeVisible();
    }
    await expect(secrets(page).getByText(/Set .* by kim-hale/)).toHaveCount(2);
    await expect(secrets(page).getByRole('list')).not.toContainText(/db\.internal|eu-west-1/);
  });

  test('BR-29: TC-29.2: the setup reader has no Add, Edit, Replace or Remove control in either list', async ({
    page,
  }) => {
    await open(page, 'setupReader', ENV);
    await expect(vars(page).getByText('DB_HOST', { exact: true })).toBeVisible();
    await expect(secrets(page).getByText('NPM_TOKEN', { exact: true })).toBeVisible();
    for (const group of [vars(page), secrets(page)]) {
      await expect(group.getByRole('button', { name: /^(Add|Edit|Replace|Remove)/ })).toHaveCount(0);
    }
  });

  test('BR-29: TC-29.3: the owner sees no read-only note and the write controls', async ({ page }) => {
    await open(page, 'owner', ENV);
    await expect(vars(page).getByRole('button', { name: 'Add variable' })).toBeVisible();
    await expect(secrets(page).getByRole('button', { name: 'Add secret' })).toBeVisible();
    await expect(page.getByText(READ_ONLY)).toHaveCount(0);
  });
});

// Runners: the limits of 500 entries and 256 KiB belong to one runner (BR-21). Large build is filled through the API
// the mock answers in the page (the same routes the page uses), so the cap is reached without 500 clicks.

interface Fill {
  name: string;
  value: string;
}

async function fillRunner(page: Page, runnerName: string, entries: Fill[]) {
  await page.evaluate(
    async ({ project, runnerName: name, entries: toAdd }) => {
      const listed: { items: Array<{ id: string; name: string }> } = await (
        await fetch(`/api/projects/${project}/runners`)
      ).json();
      const runner = listed.items.find((r) => r.name === name);
      if (!runner) throw new Error(`no runner ${name}`);
      for (const entry of toAdd) {
        const res = await fetch(`/api/runners/${runner.id}/env-vars`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(entry),
        });
        if (!res.ok) throw new Error(`could not add ${entry.name}: ${res.status}`);
      }
    },
    { project: P1, runnerName, entries },
  );
}

/** The bytes of the names and plain values a runner holds (the size rule counts both). */
async function usedBytes(page: Page, runnerName: string): Promise<number> {
  return page.evaluate(
    async ({ project, runnerName: name }) => {
      const listed: { items: Array<{ id: string; name: string }> } = await (
        await fetch(`/api/projects/${project}/runners`)
      ).json();
      const runner = listed.items.find((r) => r.name === name);
      if (!runner) throw new Error(`no runner ${name}`);
      let used = 0;
      for (const kind of ['plain', 'secret']) {
        const env: { items: Array<{ name: string; value: string | null }> } = await (
          await fetch(`/api/runners/${runner.id}/env?kind=${kind}&page=1&pageSize=100`)
        ).json();
        for (const e of env.items) used += new TextEncoder().encode(e.name + (e.value ?? '')).length;
      }
      return used;
    },
    { project: P1, runnerName },
  );
}

const rowFor = (page: Page, name: RegExp) =>
  page.getByRole('navigation', { name: 'Runners list' }).getByRole('link', { name });

async function openEnvOf(page: Page, name: RegExp) {
  await rowFor(page, name).click();
  await page.getByRole('tab', { name: 'Environment' }).click();
  await expect(vars(page).getByRole('button', { name: 'Add variable' })).toBeVisible();
}

async function addExtra(page: Page) {
  await vars(page).getByRole('button', { name: 'Add variable' }).click();
  const addForm = vars(page).getByRole('group', { name: 'Add variable' });
  await addForm.getByRole('textbox', { name: 'Name' }).fill('E2E_EXTRA');
  await addForm.getByRole('textbox', { name: 'Value' }).fill('1');
  await addForm.getByRole('button', { name: 'Add variable' }).click();
  return addForm;
}

test.describe('BR-21: the entry and size limits are per runner', () => {
  async function atEntryCap(page: Page) {
    await open(page, 'owner', ENV);
    await expect(vars(page).getByText('DB_HOST', { exact: true })).toBeVisible();
    const have = 3; // Large build: 2 variables and 1 secret
    await fillRunner(
      page,
      'Large build',
      Array.from({ length: 500 - have }, (_, i) => ({
        name: `E2E_FILL_${String(i + 1).padStart(3, '0')}`,
        value: '1',
      })),
    );
  }

  async function atSizeCap(page: Page) {
    await open(page, 'owner', ENV);
    await expect(vars(page).getByText('DB_HOST', { exact: true })).toBeVisible();
    const full = Array.from({ length: 31 }, (_, i) => ({
      name: `E2E_FILL_${String(i + 1).padStart(2, '0')}`,
      value: 'n'.repeat(8192),
    }));
    await fillRunner(page, 'Large build', full);
    // One more entry leaves 5 bytes of room: too little for E2E_EXTRA = 1 (10 bytes).
    const room = 262144 - (await usedBytes(page, 'Large build'));
    const name = 'E2E_PAD';
    await fillRunner(page, 'Large build', [{ name, value: 'p'.repeat(room - name.length - 5) }]);
  }

  test('BR-21: TC-21.1: at 500 entries, adding on Large build shows "Too many entries" and keeps the input', async ({
    page,
  }) => {
    await atEntryCap(page);
    await openEnvOf(page, /^Large build/);
    const addForm = await addExtra(page);
    await expect(addForm.getByText('Too many entries', { exact: true })).toBeVisible();
    await expect(addForm.getByText(/maximum of 500/)).toBeVisible();
    await expect(addForm.getByRole('textbox', { name: 'Name' })).toHaveValue('E2E_EXTRA');
    await expect(addForm.getByRole('textbox', { name: 'Value' })).toHaveValue('1');
    await expect(vars(page).getByRole('listitem').filter({ hasText: 'E2E_EXTRA' })).toHaveCount(0);
  });

  test('BR-21: TC-21.2: with Large build at 500 entries, adding on Triage still works', async ({ page }) => {
    await atEntryCap(page);
    await openEnvOf(page, /^Large build/);
    await addExtra(page);
    await expect(page.getByText('Too many entries', { exact: true })).toBeVisible();
    await openEnvOf(page, /^Triage/);
    await addExtra(page);
    await expect(page.getByText('Added E2E_EXTRA')).toBeVisible();
    await expect(vars(page).getByRole('listitem').filter({ hasText: 'E2E_EXTRA' })).toHaveCount(1);
  });

  test('BR-21: TC-21.3: at 256 KiB, adding on Large build shows "Too large" and keeps the input', async ({ page }) => {
    await atSizeCap(page);
    await openEnvOf(page, /^Large build/);
    const addForm = await addExtra(page);
    await expect(addForm.getByText('Too large', { exact: true })).toBeVisible();
    await expect(addForm.getByRole('textbox', { name: 'Name' })).toHaveValue('E2E_EXTRA');
    await expect(addForm.getByRole('textbox', { name: 'Value' })).toHaveValue('1');
    await expect(vars(page).getByRole('listitem').filter({ hasText: 'E2E_EXTRA' })).toHaveCount(0);
  });

  test('BR-21: TC-21.4: with Large build at 256 KiB, adding on Triage still works', async ({ page }) => {
    await atSizeCap(page);
    await openEnvOf(page, /^Large build/);
    await addExtra(page);
    await expect(page.getByText('Too large', { exact: true })).toBeVisible();
    await openEnvOf(page, /^Triage/);
    await addExtra(page);
    await expect(vars(page).getByRole('listitem').filter({ hasText: 'E2E_EXTRA' })).toHaveCount(1);
  });
});

/*
 * Credential broker (secret modes), mock side: a secret edit that would send the value somewhere new asks for the value
 * again (BR-17), and the org setting Forbidden turns the Exposed choice off (BR-18). Titles start with "Secret modes"
 * so `-g "Secret modes"` picks these only (the BR numbers above belong to the Environment tab spec). The mock has no
 * scenario key for the org setting: the specs PUT it through the page's own fetch (answered by the mock store, no
 * reload), then move between tabs by click.
 */
const addForm = (page: Page) => secrets(page).getByRole('group', { name: 'Add secret' });
const editForm = (page: Page, name: string) => secrets(page).getByRole('group', { name: `Edit ${name}` });
const secretItem = (page: Page, name: string) => secrets(page).getByRole('listitem').filter({ hasText: name });
const mode = (form: Locator, label: 'Gateway' | 'Setup only' | 'Exposed') =>
  form.getByRole('radio', { name: new RegExp(`^${label}`) });
const VALUE = 'test-token-not-real-12';
const ENTER_AGAIN = 'Enter the value again: it will go somewhere new.';

interface SecretSeed {
  mode: 'Gateway' | 'Setup only' | 'Exposed';
  hosts?: string[];
  attach?: 'Header' | 'Basic' | 'Query';
  header?: string;
  prefix?: string;
  username?: string;
  param?: string;
  methods?: string[];
}

/** Adds `name` through the Add secret form (value given), so the edit starts from a saved secret of that shape. */
async function addSecret(page: Page, name: string, seed: SecretSeed) {
  await secrets(page).getByRole('button', { name: 'Add secret' }).click();
  const f = addForm(page);
  await f.getByRole('textbox', { name: 'Name' }).fill(name);
  await f.getByLabel('Value', { exact: true }).fill(VALUE);
  await mode(f, seed.mode).check();
  if (seed.mode === 'Gateway') {
    for (const host of seed.hosts ?? []) {
      await f.getByLabel('Hosts', { exact: true }).fill(host);
      await f.getByLabel('Hosts', { exact: true }).press('Enter');
    }
    if (seed.attach) await f.getByRole('radio', { name: seed.attach, exact: true }).check();
    if (seed.header !== undefined) await f.getByLabel('Header name').fill(seed.header);
    if (seed.prefix !== undefined) await f.getByLabel('Prefix (optional)').fill(seed.prefix);
    if (seed.username !== undefined) await f.getByLabel('User name (optional)').fill(seed.username);
    if (seed.param !== undefined) await f.getByLabel('Parameter name').fill(seed.param);
    for (const m of seed.methods ?? []) await f.getByRole('checkbox', { name: m, exact: true }).check();
  }
  await f.getByRole('button', { name: 'Add secret' }).click();
  await expect(f).toHaveCount(0);
  await expect(secretItem(page, name)).toBeVisible();
}

async function openEdit(page: Page, name: string) {
  await secretItem(page, name)
    .getByRole('button', { name: `Edit ${name}` })
    .click();
  const f = editForm(page, name);
  await expect(f).toBeVisible();
  return f;
}

async function ownerWith(page: Page, name: string, seed: SecretSeed) {
  await open(page, 'owner', ENV);
  await expect(secrets(page).getByText('NPM_TOKEN', { exact: true })).toBeVisible();
  await addSecret(page, name, seed);
}

const save = (f: Locator) => f.getByRole('button', { name: 'Save', exact: true });

async function expectNeedsValue(f: Locator) {
  await save(f).click();
  await expect(f.getByText('Enter a value.', { exact: true })).toBeVisible();
  await expect(f.getByText(ENTER_AGAIN)).toBeVisible();
  await expect(f).toBeVisible();
}

async function expectSavesWithoutValue(page: Page, name: string, f: Locator) {
  await save(f).click();
  await expect(f).toHaveCount(0);
  await expect(secretItem(page, name)).toBeVisible();
}

const GW_A: SecretSeed = { mode: 'Gateway', hosts: ['a.example.com'] };

test.describe('Secret modes BR-17: the value is needed again when it would go somewhere new', () => {
  test('Secret modes BR-17: TC-17.1: Exposed to Gateway with no value shows "Enter a value." and the help, and saves nothing', async ({
    page,
  }) => {
    await ownerWith(page, 'DB_PASS', { mode: 'Exposed' });
    const f = await openEdit(page, 'DB_PASS');
    await mode(f, 'Gateway').check();
    await f.getByLabel('Hosts', { exact: true }).fill('api.example.com');
    await f.getByLabel('Hosts', { exact: true }).press('Enter');
    await f.getByLabel('Header name').fill('Authorization');
    await expectNeedsValue(f);
    await expect(secretItem(page, 'DB_PASS').getByText('Exposed', { exact: true })).toBeVisible();
  });

  test('Secret modes BR-17: TC-17.2: Exposed to Gateway with a 12-character value saves and the row shows Gateway and the host', async ({
    page,
  }) => {
    await ownerWith(page, 'DB_PASS', { mode: 'Exposed' });
    const f = await openEdit(page, 'DB_PASS');
    await mode(f, 'Gateway').check();
    await f.getByLabel('Hosts', { exact: true }).fill('api.example.com');
    await f.getByLabel('Hosts', { exact: true }).press('Enter');
    await f.getByLabel('Header name').fill('Authorization');
    await f.getByLabel('New value').fill('twelve-chars');
    await save(f).click();
    await expect(f).toHaveCount(0);
    await expect(secretItem(page, 'DB_PASS').getByText('Gateway', { exact: true })).toBeVisible();
    await expect(secretItem(page, 'DB_PASS').getByText('api.example.com', { exact: true })).toBeVisible();
  });

  test('Secret modes BR-17: TC-17.3: Exposed to Setup only with no value saves and the row shows Setup only', async ({
    page,
  }) => {
    await ownerWith(page, 'DB_PASS', { mode: 'Exposed' });
    const f = await openEdit(page, 'DB_PASS');
    await mode(f, 'Setup only').check();
    await expectSavesWithoutValue(page, 'DB_PASS', f);
    await expect(secretItem(page, 'DB_PASS').getByText('Setup only', { exact: true })).toBeVisible();
  });

  const toGateway = async (f: Locator) => {
    await mode(f, 'Gateway').check();
    await f.getByLabel('Hosts', { exact: true }).fill('api.example.com');
    await f.getByLabel('Hosts', { exact: true }).press('Enter');
    await f.getByLabel('Header name').fill('Authorization');
  };

  const needsValueCases: [string, string, string, SecretSeed, (f: Locator) => Promise<void>][] = [
    ['TC-17.4', 'Setup only to Gateway', 'E2E_SETUP_KEY', { mode: 'Setup only' }, toGateway],
    [
      'TC-17.5',
      'Gateway to Setup only',
      'GW',
      GW_A,
      async (f) => {
        await mode(f, 'Setup only').check();
      },
    ],
    [
      'TC-17.6',
      'Gateway to Exposed',
      'GW',
      GW_A,
      async (f) => {
        await mode(f, 'Exposed').check();
      },
    ],
    [
      'TC-17.7',
      'Setup only to Exposed',
      'E2E_SETUP_KEY',
      { mode: 'Setup only' },
      async (f) => {
        await mode(f, 'Exposed').check();
      },
    ],
    [
      'TC-17.8',
      'adding the host b.example.com',
      'GW',
      GW_A,
      async (f) => {
        await f.getByLabel('Hosts', { exact: true }).fill('b.example.com');
        await f.getByLabel('Hosts', { exact: true }).press('Enter');
      },
    ],
    [
      'TC-17.10',
      'also ticking POST',
      'GW',
      { ...GW_A, methods: ['GET'] },
      async (f) => {
        await f.getByRole('checkbox', { name: 'POST', exact: true }).check();
      },
    ],
    [
      'TC-17.11',
      'unticking every method',
      'GW',
      { ...GW_A, methods: ['GET', 'POST'] },
      async (f) => {
        await f.getByRole('checkbox', { name: 'GET', exact: true }).uncheck();
        await f.getByRole('checkbox', { name: 'POST', exact: true }).uncheck();
      },
    ],
    [
      'TC-17.13',
      'switching Send it as to Query',
      'GW',
      { ...GW_A, attach: 'Header', header: 'Authorization' },
      async (f) => {
        await f.getByRole('radio', { name: 'Query', exact: true }).check();
        await f.getByLabel('Parameter name').fill('key');
      },
    ],
    [
      'TC-17.14',
      'changing the Header name',
      'GW',
      { ...GW_A, attach: 'Header', header: 'Authorization' },
      async (f) => {
        await f.getByLabel('Header name').fill('X-Api-Key');
      },
    ],
    [
      'TC-17.15',
      'changing the Prefix',
      'GW',
      { ...GW_A, attach: 'Header', header: 'Authorization', prefix: 'Bearer' },
      async (f) => {
        await f.getByLabel('Prefix (optional)').fill('Token');
      },
    ],
    [
      'TC-17.16',
      'changing the Basic user name',
      'GW',
      { ...GW_A, attach: 'Basic', username: 'deploy' },
      async (f) => {
        await f.getByLabel('User name (optional)').fill('ci');
      },
    ],
    [
      'TC-17.17',
      'changing the Query parameter name',
      'GW',
      { ...GW_A, attach: 'Query', param: 'key' },
      async (f) => {
        await f.getByLabel('Parameter name').fill('token');
      },
    ],
  ];

  for (const [tc, what, name, seed, change] of needsValueCases) {
    test(`Secret modes BR-17: ${tc}: ${what} with no value shows "Enter a value." and the help and saves nothing`, async ({
      page,
    }) => {
      await ownerWith(page, name, seed);
      const f = await openEdit(page, name);
      await change(f);
      await expectNeedsValue(f);
    });
  }

  test('Secret modes BR-17: TC-17.9: removing the host b.example.com with no value saves and the row shows only a.example.com', async ({
    page,
  }) => {
    await ownerWith(page, 'GW', { mode: 'Gateway', hosts: ['a.example.com', 'b.example.com'] });
    const f = await openEdit(page, 'GW');
    await f.getByRole('button', { name: 'Remove label b.example.com' }).click();
    await expectSavesWithoutValue(page, 'GW', f);
    await expect(secretItem(page, 'GW').getByText('a.example.com', { exact: true })).toBeVisible();
    await expect(secretItem(page, 'GW')).not.toContainText('b.example.com');
  });

  test('Secret modes BR-17: TC-17.12: unticking POST with no value saves', async ({ page }) => {
    await ownerWith(page, 'GW', { ...GW_A, methods: ['GET', 'POST'] });
    const f = await openEdit(page, 'GW');
    await f.getByRole('checkbox', { name: 'POST', exact: true }).uncheck();
    await expectSavesWithoutValue(page, 'GW', f);
  });
});

/** Sets the org's Exposed secrets rule through the page's fetch (the mock store answers it), without a reload. */
async function setOrgPolicy(page: Page, policy: 'allowed' | 'forbidden') {
  const status = await page.evaluate(
    async ([orgId, value]) => {
      const res = await fetch(`/api/orgs/${orgId}/secret-policy`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ policy: value }),
      });
      return res.status;
    },
    [ids.org.acme, policy],
  );
  expect(status).toBe(200);
}

/**
 * Opens the Environment tab with the org's Exposed secrets rule already set, as the case's Given says. The rule is
 * Owner-only to change (ADR-0104), so the owner sets it through the mock API on the Setup script tab, where the policy
 * read does not run yet, then opens the tab. An org admin cannot change it: the project policy read answers what the
 * owner's rule gives that caller (`canAddExposed` follows the rule, an admin can add Exposed only under Allowed).
 */
async function openUnder(page: Page, scenario: OnboardingScenario, policy: 'allowed' | 'forbidden') {
  if (scenario !== 'owner') {
    await answerJson(page, [
      {
        path: `/api/projects/${P1}/secret-policy$`,
        body: { policy, canAddExposed: policy === 'allowed' },
      },
    ]);
  }
  await open(page, scenario, `/o/acme/p/${P1}/desk/runners?tab=script`);
  await expect(page.getByRole('tab', { name: 'Environment' })).toBeVisible();
  if (scenario === 'owner') await setOrgPolicy(page, policy);
  await page.getByRole('tab', { name: 'Environment' }).click();
  await expect(secrets(page).getByText('NPM_TOKEN', { exact: true })).toBeVisible();
}

const EXPOSED_OFF = 'Exposed secrets are turned off for this organization.';
const BANNER = 'Exposed secrets are turned off for this organization';
const BANNER_BODY =
  'Runs on this runner fail to start until you switch its exposed secrets to Gateway or Setup only, or remove them.';

test.describe('Secret modes BR-18: Forbidden turns Exposed off for everyone', () => {
  for (const [tc, who, scenario] of [
    ['TC-18.1', 'owner', 'owner'],
    ['TC-18.2', 'admin', 'orgAdmin'],
  ] as const) {
    test(`Secret modes BR-18: ${tc}: under Forbidden the ${who} sees the Exposed card disabled with its reason, Gateway and Setup only enabled`, async ({
      page,
    }) => {
      await openUnder(page, scenario, 'forbidden');
      await secrets(page).getByRole('button', { name: 'Add secret' }).click();
      const f = addForm(page);
      await expect(mode(f, 'Exposed')).toBeDisabled();
      await expect(f.getByText(EXPOSED_OFF)).toBeVisible();
      if (tc === 'TC-18.1') {
        await expect(mode(f, 'Gateway')).toBeEnabled();
        await expect(mode(f, 'Setup only')).toBeEnabled();
      }
    });
  }

  test('Secret modes BR-18: TC-18.3: under Forbidden, editing a Gateway secret shows the Exposed card disabled with its reason', async ({
    page,
  }) => {
    await openUnder(page, 'owner', 'forbidden');
    const f = await openEdit(page, 'NPM_TOKEN');
    await expect(mode(f, 'Exposed')).toBeDisabled();
    await expect(f.getByText(EXPOSED_OFF)).toBeVisible();
  });

  test('Secret modes BR-18: TC-18.4: under Forbidden, editing an Exposed secret picks no mode and says to pick Gateway or Setup only', async ({
    page,
  }) => {
    await openUnder(page, 'owner', 'forbidden');
    const f = await openEdit(page, 'SENTRY_DSN');
    await expect(mode(f, 'Exposed')).toBeDisabled();
    for (const label of ['Gateway', 'Setup only', 'Exposed'] as const) await expect(mode(f, label)).not.toBeChecked();
    await expect(f.getByText(`${EXPOSED_OFF} Pick Gateway or Setup only.`)).toBeVisible();
  });

  test('Secret modes BR-18: TC-18.5: under Allowed the Exposed card is enabled', async ({ page }) => {
    await openUnder(page, 'orgAdmin', 'allowed');
    await secrets(page).getByRole('button', { name: 'Add secret' }).click();
    await expect(mode(addForm(page), 'Exposed')).toBeEnabled();
  });

  test('Secret modes BR-18: TC-18.6: under Forbidden a runner with an Exposed secret shows the banner and "Turned off" on its row', async ({
    page,
  }) => {
    await openUnder(page, 'owner', 'forbidden');
    await expect(page.getByText(BANNER, { exact: true })).toBeVisible();
    await expect(page.getByText(BANNER_BODY)).toBeVisible();
    await expect(secretItem(page, 'SENTRY_DSN').getByText('Turned off', { exact: true })).toBeVisible();
    await expect(secretItem(page, 'NPM_TOKEN').getByText('Turned off')).toHaveCount(0);
  });

  test('Secret modes BR-18: TC-18.7: under Forbidden a runner with no Exposed secret shows no banner and no "Turned off"', async ({
    page,
  }) => {
    await openUnder(page, 'owner', 'forbidden');
    await secretItem(page, 'SENTRY_DSN').getByRole('button', { name: 'Remove SENTRY_DSN' }).click();
    await page
      .getByRole('dialog', { name: 'Remove SENTRY_DSN?' })
      .getByRole('button', { name: 'Remove secret' })
      .click();
    await expect(secretItem(page, 'SENTRY_DSN')).toHaveCount(0);
    await expect(page.getByText(BANNER, { exact: true })).toHaveCount(0);
    await expect(secrets(page).getByText('Turned off')).toHaveCount(0);
  });
});
