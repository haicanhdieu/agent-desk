import { expect, test, type Locator, type Page } from '@playwright/test';
import { ids } from '../../src/mocks/dto/ids';
import { seedOnboarding } from './mock';

/*
 * Workspace setup, Environment tab (issue 176), mock side: the variables flow (add, edit, remove) and the name and
 * value validation of the add form. The owner opens invoicer-api (3 variables DB_HOST, LOG_LEVEL, REGION; 2 secrets
 * NPM_TOKEN, SENTRY_DSN). Each test seeds before the first goto and never reloads: persistence is proved by leaving
 * the tab and returning by click.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const P1 = ids.project.invoicerApi;
const ENV = `/o/acme/p/${P1}/desk/runners?tab=environment`;

const vars = (page: Page) => page.getByRole('region', { name: 'Environment variables' });
const form = (page: Page) => vars(page).getByRole('group', { name: 'Add variable' });
const submit = (page: Page) => form(page).getByRole('button', { name: 'Add variable' });
const row = (page: Page, name: string) => vars(page).getByText(name, { exact: true });

const NAME_ERROR = 'Use letters, digits and _, and do not start with a digit.';
const EXISTS = (name: string) => `${name} already exists. A name can be used once, as a variable or a secret.`;
const RESERVED = (name: string) => `${name} is reserved: Agent Desk sets it for every run.`;

async function open(page: Page) {
  await seedOnboarding(page, 'owner');
  await page.goto(ENV);
  await expect(row(page, 'DB_HOST')).toBeVisible();
}

async function openForm(page: Page) {
  await open(page);
  await vars(page).getByRole('button', { name: 'Add variable' }).click();
  await expect(form(page)).toBeVisible();
}

async function fillAndSubmit(page: Page, name: string, value?: string) {
  await form(page).getByRole('textbox', { name: 'Name' }).fill(name);
  if (value !== undefined) await form(page).getByRole('textbox', { name: 'Value' }).fill(value);
  await submit(page).click();
}

async function leaveAndReturn(page: Page) {
  await page.getByRole('tab', { name: 'Setup script' }).click();
  await page.getByRole('tab', { name: 'Environment' }).click();
  await expect(vars(page).getByRole('button', { name: 'Add variable' })).toBeVisible();
}

const editButtons = (page: Page): Locator => vars(page).getByRole('button', { name: /^Edit / });

test.describe('BR-6: add a variable', () => {
  test('BR-6: TC-6.1: adding AWS_REGION shows the row, closes the form, toasts, focuses Add variable and keeps the row after leaving the tab', async ({
    page,
  }) => {
    await openForm(page);
    await expect(row(page, 'AWS_REGION')).toHaveCount(0);
    await fillAndSubmit(page, 'AWS_REGION', 'us-east-1');
    await expect(row(page, 'AWS_REGION')).toBeVisible();
    await expect(vars(page).getByText('us-east-1', { exact: true })).toBeVisible();
    await expect(form(page)).toHaveCount(0);
    await expect(page.getByText('Added AWS_REGION')).toBeVisible();
    await expect(vars(page).getByRole('button', { name: 'Add variable' })).toBeFocused();
    await leaveAndReturn(page);
    await expect(row(page, 'AWS_REGION')).toBeVisible();
    await expect(vars(page).getByText('us-east-1', { exact: true })).toBeVisible();
  });

  test('BR-6: TC-6.3: a variable with an empty value is added and its value reads Empty', async ({ page }) => {
    await openForm(page);
    await fillAndSubmit(page, 'EMPTY_ONE');
    await expect(row(page, 'EMPTY_ONE')).toBeVisible();
    await expect(
      vars(page).getByRole('listitem').filter({ hasText: 'EMPTY_ONE' }).getByText('Empty', { exact: true }),
    ).toBeVisible();
  });
});

test.describe('BR-7: edit a variable', () => {
  test('BR-7: TC-7.1: editing DB_HOST opens in place with a read-only name and the new value stays after leaving the tab', async ({
    page,
  }) => {
    await open(page);
    await vars(page).getByRole('button', { name: 'Edit DB_HOST' }).click();
    const edit = vars(page).getByRole('group', { name: 'Edit DB_HOST' });
    await expect(edit).toBeVisible();
    await expect(edit.getByRole('textbox', { name: 'Name' })).toHaveCount(0);
    await expect(edit.getByText('DB_HOST', { exact: true })).toBeVisible();
    await expect(edit.getByRole('textbox', { name: 'Value' })).toHaveValue('db.internal.example.com');
    const value = vars(page).getByRole('textbox', { name: 'Value' });
    await value.fill('db.internal');
    await vars(page).getByRole('button', { name: 'Save' }).click();
    await expect(vars(page).getByRole('button', { name: 'Save' })).toHaveCount(0);
    await expect(vars(page).getByText('db.internal', { exact: true })).toBeVisible();
    await leaveAndReturn(page);
    await expect(vars(page).getByText('db.internal', { exact: true })).toBeVisible();
    await expect(vars(page).getByText('db.internal.example.com', { exact: true })).toHaveCount(0);
  });

  test('BR-7: TC-7.3: cancelling an edit closes the form and DB_HOST keeps its previous value', async ({ page }) => {
    await open(page);
    await vars(page).getByRole('button', { name: 'Edit DB_HOST' }).click();
    await vars(page).getByRole('textbox', { name: 'Value' }).fill('something-else');
    await vars(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(vars(page).getByRole('textbox', { name: 'Value' })).toHaveCount(0);
    await expect(vars(page).getByText('db.internal.example.com', { exact: true })).toBeVisible();
    await expect(vars(page).getByText('something-else')).toHaveCount(0);
  });
});

test.describe('BR-8: remove a variable', () => {
  test('BR-8: TC-8.1: removing DB_HOST asks in a dialog, drops the row, focuses Add variable and stays gone', async ({
    page,
  }) => {
    await open(page);
    await vars(page).getByRole('button', { name: 'Remove DB_HOST' }).click();
    const dialog = page.getByRole('dialog', { name: 'Remove DB_HOST?' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('Runs that start after this do not get it. Running runs keep it.')).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Keep' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Remove variable' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row(page, 'DB_HOST')).toHaveCount(0);
    await expect(vars(page).getByRole('button', { name: 'Add variable' })).toBeFocused();
    await leaveAndReturn(page);
    await expect(row(page, 'DB_HOST')).toHaveCount(0);
    await expect(row(page, 'LOG_LEVEL')).toBeVisible();
  });

  test('BR-8: TC-8.3: pressing Keep closes the dialog and DB_HOST is still listed', async ({ page }) => {
    await open(page);
    await vars(page).getByRole('button', { name: 'Remove DB_HOST' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Keep' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(row(page, 'DB_HOST')).toBeVisible();
  });
});

test.describe('BR-12: invalid names', () => {
  test('BR-12: TC-12.1: an empty name shows "Enter a name.", adds nothing and keeps the typed value', async ({
    page,
  }) => {
    await openForm(page);
    await fillAndSubmit(page, '', 'x');
    await expect(form(page).getByText('Enter a name.')).toBeVisible();
    await expect(editButtons(page)).toHaveCount(3);
    await expect(form(page).getByRole('textbox', { name: 'Value' })).toHaveValue('x');
  });

  for (const [tc, name] of [
    ['TC-12.2', '1BAD'],
    ['TC-12.3', 'MY VAR'],
    ['TC-12.4', 'MY-VAR'],
  ] as const) {
    test(`BR-12: ${tc}: the name "${name}" shows the Name error and adds nothing`, async ({ page }) => {
      await openForm(page);
      await fillAndSubmit(page, name, 'x');
      await expect(form(page).getByText(NAME_ERROR)).toBeVisible();
      await expect(editButtons(page)).toHaveCount(3);
      await expect(row(page, name)).toHaveCount(0);
    });
  }

  test('BR-12: TC-12.5: a name with a leading space is rejected with a Name error, not fixed silently', async ({
    page,
  }) => {
    await openForm(page);
    await fillAndSubmit(page, ' DB', 'x');
    await expect(form(page).getByText(NAME_ERROR)).toBeVisible();
    await expect(form(page).getByRole('textbox', { name: 'Name' })).toHaveAttribute('aria-invalid', 'true');
    await expect(form(page).getByRole('textbox', { name: 'Name' })).toHaveValue(' DB');
    await expect(editButtons(page)).toHaveCount(3);
    await expect(row(page, 'DB')).toHaveCount(0);
  });

  test('BR-12: TC-12.6: a name of 129 characters shows "Use 128 characters or fewer." and adds nothing', async ({
    page,
  }) => {
    await openForm(page);
    await fillAndSubmit(page, 'A'.repeat(129), 'x');
    await expect(form(page).getByText('Use 128 characters or fewer.')).toBeVisible();
    await expect(editButtons(page)).toHaveCount(3);
  });

  for (const [tc, name] of [
    ['TC-12.7', 'A'.repeat(128)],
    ['TC-12.8', 'A'],
    ['TC-12.9', '_A1'],
  ] as const) {
    test(`BR-12: ${tc}: the valid name of ${name.length} characters "${name.slice(0, 8)}" is added with no Name error`, async ({
      page,
    }) => {
      await openForm(page);
      await fillAndSubmit(page, name, 'x');
      await expect(row(page, name)).toBeVisible();
      await expect(editButtons(page)).toHaveCount(4);
      await expect(page.getByText(NAME_ERROR)).toHaveCount(0);
      await expect(page.getByText('Use 128 characters or fewer.')).toHaveCount(0);
    });
  }
});

test.describe('BR-13: reserved names', () => {
  test('BR-13: TC-13.1: PATH shows "PATH is reserved: Agent Desk sets it for every run." and adds nothing', async ({
    page,
  }) => {
    await openForm(page);
    await fillAndSubmit(page, 'PATH', 'x');
    await expect(form(page).getByText(RESERVED('PATH'))).toBeVisible();
    await expect(editButtons(page)).toHaveCount(3);
    await expect(row(page, 'PATH')).toHaveCount(0);
  });

  test('BR-13: TC-13.3: AGENTDESK_X (a reserved prefix) shows a reserved-name error and adds nothing', async ({
    page,
  }) => {
    await openForm(page);
    await fillAndSubmit(page, 'AGENTDESK_X', 'x');
    await expect(form(page).getByText(RESERVED('AGENTDESK_X'))).toBeVisible();
    await expect(editButtons(page)).toHaveCount(3);
    await expect(row(page, 'AGENTDESK_X')).toHaveCount(0);
  });

  for (const [tc, name] of [
    ['TC-13.4', 'PATHS'],
    ['TC-13.5', 'MY_RUN_ID'],
  ] as const) {
    test(`BR-13: ${tc}: the near-miss ${name} is added with no reserved error`, async ({ page }) => {
      await openForm(page);
      await fillAndSubmit(page, name, 'x');
      await expect(row(page, name)).toBeVisible();
      await expect(page.getByText(/is reserved/)).toHaveCount(0);
    });
  }
});

test.describe('BR-14: duplicate names', () => {
  test('BR-14: TC-14.1: adding DB_HOST again shows the exists error, keeps the typed value and the old value', async ({
    page,
  }) => {
    await openForm(page);
    await fillAndSubmit(page, 'DB_HOST', 'other');
    await expect(form(page).getByText(EXISTS('DB_HOST'))).toBeVisible();
    await expect(form(page).getByRole('textbox', { name: 'Value' })).toHaveValue('other');
    await expect(vars(page).getByText('db.internal.example.com', { exact: true })).toBeVisible();
    await expect(editButtons(page)).toHaveCount(3);
  });

  test('BR-14: TC-14.2: adding a variable named like the secret NPM_TOKEN shows the exists error and leaves the secret', async ({
    page,
  }) => {
    await openForm(page);
    await fillAndSubmit(page, 'NPM_TOKEN', 'x');
    await expect(form(page).getByText(EXISTS('NPM_TOKEN'))).toBeVisible();
    await expect(editButtons(page)).toHaveCount(3);
    await expect(row(page, 'NPM_TOKEN')).toHaveCount(0);
    await expect(
      page.getByRole('region', { name: 'Secrets' }).getByRole('button', { name: 'Edit NPM_TOKEN' }),
    ).toBeVisible();
  });

  test('BR-14: TC-14.5: db_host is added next to DB_HOST (names are case-sensitive)', async ({ page }) => {
    await openForm(page);
    await fillAndSubmit(page, 'db_host', 'lower');
    await expect(row(page, 'db_host')).toBeVisible();
    await expect(row(page, 'DB_HOST')).toBeVisible();
    await expect(editButtons(page)).toHaveCount(4);
  });
});

test.describe('BR-25: value size', () => {
  test('BR-25: TC-25.1: a value of 8193 characters shows "Use 8 KiB or less." and adds nothing', async ({ page }) => {
    await openForm(page);
    await fillAndSubmit(page, 'BIG_ONE', 'v'.repeat(8193));
    await expect(form(page).getByText('Use 8 KiB or less.')).toBeVisible();
    await expect(row(page, 'BIG_ONE')).toHaveCount(0);
    await expect(editButtons(page)).toHaveCount(3);
  });

  test('BR-25: TC-25.3: a value of 8192 characters is added with no Value error', async ({ page }) => {
    await openForm(page);
    await fillAndSubmit(page, 'BIG_ONE', 'v'.repeat(8192));
    await expect(row(page, 'BIG_ONE')).toBeVisible();
    await expect(page.getByText('Use 8 KiB or less.')).toHaveCount(0);
    await expect(editButtons(page)).toHaveCount(4);
  });
});

// Runners: variables and names are kept per runner (BR-20, BR-22). The drawn set holds Large build (2 variables,
// 1 secret) and Triage (none). A row always opens a runner on General, so each switch is a row click and a tab click.

const rowLink = (page: Page, name: RegExp) =>
  page.getByRole('navigation', { name: 'Runners list' }).getByRole('link', { name });
const entry = (page: Page, name: string): Locator => vars(page).getByRole('listitem').filter({ hasText: name });
const secretRegion = (page: Page) => page.getByRole('region', { name: 'Secrets' });
const secretEntry = (page: Page, name: string): Locator =>
  secretRegion(page).getByRole('listitem').filter({ hasText: name });

async function openRunnerEnv(page: Page, name: RegExp) {
  await rowLink(page, name).click();
  await page.getByRole('tab', { name: 'Environment' }).click();
  await expect(vars(page).getByRole('button', { name: 'Add variable' })).toBeVisible();
}

async function addVariable(page: Page, name: string, value: string) {
  await vars(page).getByRole('button', { name: 'Add variable' }).click();
  await fillAndSubmit(page, name, value);
}

async function addSecret(page: Page, name: string, value: string) {
  await secretRegion(page).getByRole('button', { name: 'Add secret' }).click();
  const secretForm = secretRegion(page).getByRole('group', { name: 'Add secret' });
  await secretForm.getByRole('textbox', { name: 'Name' }).fill(name);
  await secretForm.getByLabel('Value', { exact: true }).fill(value);
  await secretForm.getByRole('radio', { name: /^Exposed/ }).check();
  await secretForm.getByRole('button', { name: 'Add secret' }).click();
}

test.describe('BR-20: a variable or secret belongs to one runner', () => {
  test('BR-20: TC-20.1: a variable added on Large build shows there, also after coming back', async ({ page }) => {
    await open(page);
    await openRunnerEnv(page, /^Large build/);
    await addVariable(page, 'E2E_ONLY_LARGE', '1');
    await expect(page.getByText('Added E2E_ONLY_LARGE')).toBeVisible();
    await openRunnerEnv(page, /^Triage/);
    await openRunnerEnv(page, /^Large build/);
    await expect(entry(page, 'E2E_ONLY_LARGE')).toContainText('1');
  });

  test('BR-20: TC-20.2: the variable added on Large build is not on Triage', async ({ page }) => {
    await open(page);
    await openRunnerEnv(page, /^Large build/);
    await addVariable(page, 'E2E_ONLY_LARGE', '1');
    await expect(row(page, 'E2E_ONLY_LARGE')).toBeVisible();
    await openRunnerEnv(page, /^Triage/);
    await expect(row(page, 'E2E_ONLY_LARGE')).toHaveCount(0);
  });

  test('BR-20: TC-20.3: a secret added on Large build shows masked there and is not on Triage', async ({ page }) => {
    await open(page);
    await openRunnerEnv(page, /^Large build/);
    await addSecret(page, 'E2E_LARGE_TOKEN', 'secret-123');
    const item = secretEntry(page, 'E2E_LARGE_TOKEN');
    await expect(item.getByText('••••••••')).toBeVisible();
    await expect(item.getByText(/^Set just now by .+/)).toBeVisible();
    await expect(page.locator('body')).not.toContainText('secret-123');
    await openRunnerEnv(page, /^Triage/);
    await expect(secretRegion(page).getByText('E2E_LARGE_TOKEN', { exact: true })).toHaveCount(0);
  });

  test('BR-20: TC-20.4: editing E2E_SHARED on Large build leaves Triage with its own value', async ({ page }) => {
    await open(page);
    await openRunnerEnv(page, /^Large build/);
    await addVariable(page, 'E2E_SHARED', 'a');
    await expect(row(page, 'E2E_SHARED')).toBeVisible();
    await openRunnerEnv(page, /^Triage/);
    await addVariable(page, 'E2E_SHARED', 'b');
    await expect(row(page, 'E2E_SHARED')).toBeVisible();
    await openRunnerEnv(page, /^Large build/);
    await vars(page).getByRole('button', { name: 'Edit E2E_SHARED' }).click();
    await vars(page).getByRole('textbox', { name: 'Value' }).fill('c');
    await vars(page).getByRole('button', { name: 'Save' }).click();
    await expect(vars(page).getByRole('button', { name: 'Save' })).toHaveCount(0);
    await expect(entry(page, 'E2E_SHARED')).toContainText('c');
    await openRunnerEnv(page, /^Triage/);
    await expect(entry(page, 'E2E_SHARED')).toContainText('b');
    await expect(entry(page, 'E2E_SHARED')).not.toContainText('c');
  });

  test('BR-20: TC-20.5: replacing a secret on Large build shows "Set just now by" and no value', async ({ page }) => {
    await open(page);
    await openRunnerEnv(page, /^Large build/);
    await addSecret(page, 'E2E_LARGE_TOKEN', 'secret-123');
    await expect(secretRegion(page).getByText('E2E_LARGE_TOKEN', { exact: true })).toBeVisible();
    await secretRegion(page).getByRole('button', { name: 'Edit E2E_LARGE_TOKEN' }).click();
    await secretRegion(page).getByLabel('New value', { exact: true }).fill('secret-456');
    await secretRegion(page).getByRole('button', { name: 'Save' }).click();
    await expect(secretEntry(page, 'E2E_LARGE_TOKEN').getByText(/^Set just now by .+/)).toBeVisible();
    await expect(page.locator('body')).not.toContainText('secret-456');
  });

  test('BR-20: TC-20.6: removing E2E_SHARED on Large build leaves it on Triage', async ({ page }) => {
    await open(page);
    await openRunnerEnv(page, /^Large build/);
    await addVariable(page, 'E2E_SHARED', 'a');
    await expect(row(page, 'E2E_SHARED')).toBeVisible();
    await openRunnerEnv(page, /^Triage/);
    await addVariable(page, 'E2E_SHARED', 'b');
    await expect(row(page, 'E2E_SHARED')).toBeVisible();
    await openRunnerEnv(page, /^Large build/);
    await vars(page).getByRole('button', { name: 'Remove E2E_SHARED' }).click();
    await page
      .getByRole('dialog', { name: 'Remove E2E_SHARED?' })
      .getByRole('button', { name: 'Remove variable' })
      .click();
    await expect(row(page, 'E2E_SHARED')).toHaveCount(0);
    await openRunnerEnv(page, /^Triage/);
    await expect(row(page, 'E2E_SHARED')).toBeVisible();
  });

  test('BR-20: TC-20.7: removing a secret on Large build drops it from that runner', async ({ page }) => {
    await open(page);
    await openRunnerEnv(page, /^Large build/);
    await addSecret(page, 'E2E_LARGE_TOKEN', 'secret-123');
    await expect(secretRegion(page).getByText('E2E_LARGE_TOKEN', { exact: true })).toBeVisible();
    await secretRegion(page).getByRole('button', { name: 'Remove E2E_LARGE_TOKEN' }).click();
    await page
      .getByRole('dialog', { name: 'Remove E2E_LARGE_TOKEN?' })
      .getByRole('button', { name: 'Remove secret' })
      .click();
    await expect(secretRegion(page).getByText('E2E_LARGE_TOKEN', { exact: true })).toHaveCount(0);
    await openRunnerEnv(page, /^Triage/);
    await openRunnerEnv(page, /^Large build/);
    await expect(secretRegion(page).getByText('E2E_LARGE_TOKEN', { exact: true })).toHaveCount(0);
  });
});

test.describe('BR-22: a name is unique on its runner only', () => {
  test('BR-22: TC-22.1: adding E2E_DUP twice on Large build shows "already exists" and keeps the first value', async ({
    page,
  }) => {
    await open(page);
    await openRunnerEnv(page, /^Large build/);
    await addVariable(page, 'E2E_DUP', '1');
    await expect(row(page, 'E2E_DUP')).toBeVisible();
    await addVariable(page, 'E2E_DUP', '2');
    await expect(form(page).getByText(EXISTS('E2E_DUP'))).toBeVisible();
    await expect(form(page).getByRole('textbox', { name: 'Value' })).toHaveValue('2');
    await expect(entry(page, 'E2E_DUP').getByText('1', { exact: true })).toBeVisible();
  });

  test('BR-22: TC-22.2: a secret named like a variable on Large build shows "already exists" and is not listed', async ({
    page,
  }) => {
    await open(page);
    await openRunnerEnv(page, /^Large build/);
    await addVariable(page, 'E2E_DUP', '1');
    await expect(row(page, 'E2E_DUP')).toBeVisible();
    await addSecret(page, 'E2E_DUP', 'secret-123');
    await expect(secretRegion(page).getByText(EXISTS('E2E_DUP'))).toBeVisible();
    await expect(secretRegion(page).getByRole('listitem').filter({ hasText: 'E2E_DUP' })).toHaveCount(0);
  });

  test('BR-22: TC-22.3: the same name is allowed on Triage and Large build keeps its own value', async ({ page }) => {
    await open(page);
    await openRunnerEnv(page, /^Large build/);
    await addVariable(page, 'E2E_DUP', '1');
    await expect(row(page, 'E2E_DUP')).toBeVisible();
    await openRunnerEnv(page, /^Triage/);
    await addVariable(page, 'E2E_DUP', '3');
    await expect(entry(page, 'E2E_DUP')).toContainText('3');
    await openRunnerEnv(page, /^Large build/);
    await expect(entry(page, 'E2E_DUP')).toContainText('1');
    await expect(entry(page, 'E2E_DUP')).not.toContainText('3');
  });
});
