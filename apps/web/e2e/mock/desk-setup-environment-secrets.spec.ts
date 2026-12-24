import { expect, test, type Locator, type Page } from '@playwright/test';
import { ids } from '../../src/mocks/dto/ids';
import { seedLists, seedOnboarding } from './mock';

/*
 * Workspace setup, Environment tab (issue 176), mock side: the secrets flow (add, replace, remove), the name and value
 * validation of the secret form, and the no-value rule (a typed secret value never appears in the page text). The owner
 * opens invoicer-api (variable DB_HOST; secrets NPM_TOKEN, SENTRY_DSN). Each test seeds before the first goto and never
 * reloads: persistence is proved by leaving the tab and returning by click.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const P1 = ids.project.invoicerApi;
const ENV = `/o/acme/p/${P1}/desk/runners?tab=environment`;

const secrets = (page: Page) => page.getByRole('region', { name: 'Secrets' });
const form = (page: Page) => secrets(page).getByRole('group', { name: 'Add secret' });
const submit = (page: Page) => form(page).getByRole('button', { name: 'Add secret' });
const row = (page: Page, name: string) => secrets(page).getByText(name, { exact: true });
const item = (page: Page, name: string): Locator => secrets(page).getByRole('listitem').filter({ hasText: name });
const replaceButtons = (page: Page): Locator => secrets(page).getByRole('button', { name: /^Edit / });
const nameField = (page: Page) => form(page).getByRole('textbox', { name: 'Name', exact: true });
const valueField = (page: Page) => form(page).getByLabel('Value', { exact: true });

const NAME_ERROR = 'Use letters, digits and _, and do not start with a digit.';
const EXISTS = (name: string) => `${name} already exists. A name can be used once, as a variable or a secret.`;
const TOO_SHORT = 'Too short to hide in logs.';

async function open(page: Page) {
  await seedOnboarding(page, 'owner');
  await page.goto(ENV);
  await expect(row(page, 'NPM_TOKEN')).toBeVisible();
}

async function openForm(page: Page) {
  await open(page);
  await secrets(page).getByRole('button', { name: 'Add secret' }).click();
  await expect(form(page)).toBeVisible();
}

async function fillAndSubmit(page: Page, name: string, value?: string) {
  await nameField(page).fill(name);
  if (value !== undefined) await valueField(page).fill(value);
  // A secret needs a mode; Exposed is today's behaviour under the default Allowed policy.
  await form(page)
    .getByRole('radio', { name: /^Exposed/ })
    .check();
  await submit(page).click();
}

async function leaveAndReturn(page: Page) {
  await page.getByRole('tab', { name: 'Setup script' }).click();
  await page.getByRole('tab', { name: 'Environment' }).click();
  await expect(secrets(page).getByRole('button', { name: 'Add secret' })).toBeVisible();
}

async function noValueOnPage(page: Page, value: string) {
  await expect(page.locator('body')).not.toContainText(value);
}

test.describe('BR-9: add a secret', () => {
  test('BR-9: TC-9.1: adding API_KEY lists it with the mask and "Set just now by", closes the form and never shows the value', async ({
    page,
  }) => {
    const value = 'test-token-not-real-1';
    await openForm(page);
    await fillAndSubmit(page, 'API_KEY', value);
    await expect(row(page, 'API_KEY')).toBeVisible();
    await expect(item(page, 'API_KEY').getByText('Value hidden', { exact: true })).toBeAttached();
    await expect(item(page, 'API_KEY').getByText('••••••••')).toBeVisible();
    await expect(item(page, 'API_KEY').getByText(/^Set just now by .+/)).toBeVisible();
    await expect(form(page)).toHaveCount(0);
    await noValueOnPage(page, value);
  });
});

test.describe('BR-10: replace a secret', () => {
  test('BR-10: TC-10.1: pressing Edit NPM_TOKEN shows an empty password input "New value" and not the stored value', async ({
    page,
  }) => {
    await open(page);
    await secrets(page).getByRole('button', { name: 'Edit NPM_TOKEN' }).click();
    const input = secrets(page).getByLabel('New value', { exact: true });
    await expect(input).toBeVisible();
    await expect(input).toHaveAttribute('type', 'password');
    await expect(input).toHaveValue('');
  });

  test('BR-10: TC-10.2: saving a new value closes the input, updates the line to "Set just now by" and never shows the value', async ({
    page,
  }) => {
    const value = 'test-token-not-real-2';
    await open(page);
    await secrets(page).getByRole('button', { name: 'Edit NPM_TOKEN' }).click();
    await secrets(page).getByLabel('New value', { exact: true }).fill(value);
    await secrets(page).getByRole('button', { name: 'Save' }).click();
    await expect(secrets(page).getByLabel('New value', { exact: true })).toHaveCount(0);
    await expect(item(page, 'NPM_TOKEN').getByText(/^Set just now by .+/)).toBeVisible();
    await noValueOnPage(page, value);
  });

  test('BR-10: TC-10.3: Save is disabled while "New value" is empty and Cancel leaves the "Set ... by ..." line unchanged', async ({
    page,
  }) => {
    await open(page);
    const before = await item(page, 'NPM_TOKEN')
      .getByText(/^Set .+ by .+/)
      .innerText();
    await secrets(page).getByRole('button', { name: 'Edit NPM_TOKEN' }).click();
    await expect(secrets(page).getByLabel('New value', { exact: true })).toHaveValue('');
    await expect(secrets(page).getByRole('button', { name: 'Save' })).toBeDisabled();
    await secrets(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(secrets(page).getByLabel('New value', { exact: true })).toHaveCount(0);
    await expect(item(page, 'NPM_TOKEN').getByText(before, { exact: true })).toBeVisible();
  });
});

test.describe('BR-11: remove a secret', () => {
  test('BR-11: TC-11.1: removing NPM_TOKEN asks in a dialog, drops the row and it stays gone after leaving the tab', async ({
    page,
  }) => {
    await open(page);
    await secrets(page).getByRole('button', { name: 'Remove NPM_TOKEN' }).click();
    const dialog = page.getByRole('dialog', { name: 'Remove NPM_TOKEN?' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Keep' })).toBeVisible();
    await dialog.getByRole('button', { name: 'Remove secret' }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row(page, 'NPM_TOKEN')).toHaveCount(0);
    await leaveAndReturn(page);
    await expect(row(page, 'NPM_TOKEN')).toHaveCount(0);
  });

  test('BR-11: TC-11.3: pressing Keep closes the dialog and NPM_TOKEN is still listed', async ({ page }) => {
    await open(page);
    await secrets(page).getByRole('button', { name: 'Remove NPM_TOKEN' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Keep' }).click();
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(row(page, 'NPM_TOKEN')).toBeVisible();
  });
});

test.describe('BR-12, BR-13, BR-14: secret names', () => {
  test('BR-12: TC-12.10: the secret name 1BAD shows the Name error and adds no secret', async ({ page }) => {
    const value = 'test-token-not-real-3';
    await openForm(page);
    const count = await replaceButtons(page).count();
    await fillAndSubmit(page, '1BAD', value);
    await expect(form(page).getByText(NAME_ERROR)).toBeVisible();
    await expect(replaceButtons(page)).toHaveCount(count);
    await expect(row(page, '1BAD')).toHaveCount(0);
    await noValueOnPage(page, value);
  });

  test('BR-13: TC-13.2: GITHUB_TOKEN shows "GITHUB_TOKEN is reserved: Agent Desk sets it for every run." and adds no secret', async ({
    page,
  }) => {
    const value = 'test-token-not-real-4';
    await openForm(page);
    const count = await replaceButtons(page).count();
    await fillAndSubmit(page, 'GITHUB_TOKEN', value);
    await expect(form(page).getByText('GITHUB_TOKEN is reserved: Agent Desk sets it for every run.')).toBeVisible();
    await expect(replaceButtons(page)).toHaveCount(count);
    await expect(row(page, 'GITHUB_TOKEN')).toHaveCount(0);
    await noValueOnPage(page, value);
  });

  test('BR-14: TC-14.3: a secret named like the variable DB_HOST shows the exists error and adds no secret', async ({
    page,
  }) => {
    const value = 'test-token-not-real-5';
    await openForm(page);
    const count = await replaceButtons(page).count();
    await fillAndSubmit(page, 'DB_HOST', value);
    await expect(form(page).getByText(EXISTS('DB_HOST'))).toBeVisible();
    await expect(replaceButtons(page)).toHaveCount(count);
    await expect(row(page, 'DB_HOST')).toHaveCount(0);
    await noValueOnPage(page, value);
  });

  test('BR-14: TC-14.4: adding NPM_TOKEN again shows the exists error and its "Set ... by ..." line is unchanged', async ({
    page,
  }) => {
    const value = 'test-token-not-real-6';
    await openForm(page);
    const before = await item(page, 'NPM_TOKEN')
      .getByText(/^Set .+ by .+/)
      .innerText();
    await fillAndSubmit(page, 'NPM_TOKEN', value);
    await expect(form(page).getByText(EXISTS('NPM_TOKEN'))).toBeVisible();
    await expect(item(page, 'NPM_TOKEN').getByText(before, { exact: true })).toBeVisible();
    await noValueOnPage(page, value);
  });
});

test.describe('BR-15: secret value length', () => {
  test('BR-15: TC-15.1: an empty value shows "Enter a value." and adds no secret', async ({ page }) => {
    await openForm(page);
    const count = await replaceButtons(page).count();
    await fillAndSubmit(page, 'SHORT_ONE');
    await expect(form(page).getByText('Enter a value.')).toBeVisible();
    await expect(replaceButtons(page)).toHaveCount(count);
    await expect(row(page, 'SHORT_ONE')).toHaveCount(0);
  });

  test('BR-15: TC-15.2: a 5-character value shows "Too short to hide in logs." and adds no secret', async ({
    page,
  }) => {
    const value = '12345';
    await openForm(page);
    const count = await replaceButtons(page).count();
    await fillAndSubmit(page, 'SHORT_ONE', value);
    await expect(form(page).getByText(TOO_SHORT)).toBeVisible();
    await expect(replaceButtons(page)).toHaveCount(count);
    await expect(row(page, 'SHORT_ONE')).toHaveCount(0);
    await noValueOnPage(page, value);
  });

  test('BR-15: TC-15.3: a 6-character value adds the secret with the mask', async ({ page }) => {
    await openForm(page);
    await fillAndSubmit(page, 'SHORT_ONE', '123456');
    await expect(row(page, 'SHORT_ONE')).toBeVisible();
    await expect(item(page, 'SHORT_ONE').getByText('••••••••')).toBeVisible();
    await expect(page.getByText(TOO_SHORT)).toHaveCount(0);
    await noValueOnPage(page, '123456');
  });

  test('BR-15: TC-15.4: the Add secret form shows the help "At least 6 characters." on Value', async ({ page }) => {
    await openForm(page);
    await expect(form(page).getByText('At least 6 characters.')).toBeVisible();
  });

  test('BR-15: TC-15.5: replacing NPM_TOKEN with 12345 shows "Too short to hide in logs." and the line is unchanged', async ({
    page,
  }) => {
    const value = '12345';
    await open(page);
    const before = await item(page, 'NPM_TOKEN')
      .getByText(/^Set .+ by .+/)
      .innerText();
    await secrets(page).getByRole('button', { name: 'Edit NPM_TOKEN' }).click();
    await secrets(page).getByLabel('New value', { exact: true }).fill(value);
    await secrets(page).getByRole('button', { name: 'Save' }).click();
    await expect(secrets(page).getByText(TOO_SHORT)).toBeVisible();
    // The row is replaced by the form while it is open, so the line is read after closing it with Cancel.
    await secrets(page).getByRole('button', { name: 'Cancel' }).click();
    await expect(item(page, 'NPM_TOKEN').getByText(before, { exact: true })).toBeVisible();
    await noValueOnPage(page, value);
  });
});

test.describe('BR-17: no secret value on any screen', () => {
  test('BR-17: TC-17.1: the Value input hides what is typed, the saved value is not in the page and Replace starts empty', async ({
    page,
  }) => {
    const value = 'test-token-not-real-7';
    await openForm(page);
    const input = valueField(page);
    await expect(input).toHaveAttribute('type', 'password');
    await expect(input).toHaveAttribute('autocomplete', 'new-password');
    await fillAndSubmit(page, 'API_KEY', value);
    await expect(row(page, 'API_KEY')).toBeVisible();
    await noValueOnPage(page, value);
    await secrets(page).getByRole('button', { name: 'Edit API_KEY' }).click();
    await expect(secrets(page).getByLabel('New value', { exact: true })).toHaveValue('');
    await noValueOnPage(page, value);
  });

  test('BR-17: TC-17.2: a failed submit on the name shows the Name error and the page text does not contain the value', async ({
    page,
  }) => {
    const value = 'test-token-not-real-8';
    await openForm(page);
    await fillAndSubmit(page, '1BAD', value);
    await expect(form(page).getByText(NAME_ERROR)).toBeVisible();
    await noValueOnPage(page, value);
  });

  test('BR-17: TC-17.3: a failed submit with 12345 shows "Too short to hide in logs." and the page text does not contain 12345', async ({
    page,
  }) => {
    await openForm(page);
    await fillAndSubmit(page, 'API_KEY', '12345');
    await expect(form(page).getByText(TOO_SHORT)).toBeVisible();
    await noValueOnPage(page, '12345');
  });

  test('BR-17: TC-17.4: after saving API_KEY, the Replace form has Show value but it reveals nothing and New value starts empty', async ({
    page,
  }) => {
    const value = 'test-token-not-real-9';
    await openForm(page);
    await fillAndSubmit(page, 'API_KEY', value);
    await expect(row(page, 'API_KEY')).toBeVisible();
    await secrets(page).getByRole('button', { name: 'Edit API_KEY' }).click();
    const input = secrets(page).getByLabel('New value', { exact: true });
    await expect(input).toHaveValue('');
    await noValueOnPage(page, value);
    const show = secrets(page).getByRole('button', { name: 'Show value' });
    await expect(show).toBeVisible();
    await show.click();
    await expect(secrets(page).getByRole('button', { name: 'Hide value' })).toBeVisible();
    await expect(input).toHaveAttribute('type', 'text');
    await expect(input).toHaveValue('');
    await noValueOnPage(page, value);
  });
});

test.describe('BR-25: secret size', () => {
  test('BR-25: TC-25.2: a secret of 8193 characters shows "Use 8 KiB or less." and adds nothing', async ({ page }) => {
    const value = 'v'.repeat(8193);
    await openForm(page);
    const count = await replaceButtons(page).count();
    await fillAndSubmit(page, 'BIG_SECRET', value);
    await expect(form(page).getByText('Use 8 KiB or less.')).toBeVisible();
    await expect(row(page, 'BIG_SECRET')).toHaveCount(0);
    await expect(replaceButtons(page)).toHaveCount(count);
    await noValueOnPage(page, value);
  });

  test('BR-25: TC-25.4: a secret of 8192 characters is added with the mask and no Value error', async ({ page }) => {
    const value = 'v'.repeat(8192);
    await openForm(page);
    await fillAndSubmit(page, 'BIG_SECRET', value);
    await expect(row(page, 'BIG_SECRET')).toBeVisible();
    await expect(item(page, 'BIG_SECRET').getByText('••••••••')).toBeVisible();
    await expect(page.getByText('Use 8 KiB or less.')).toHaveCount(0);
    await noValueOnPage(page, value);
  });
});

/*
 * Credential broker (secret modes), mock side: the mode picker on the add form, the Gateway host, attach and method
 * validation, and the mode and hosts each row shows. Titles start with "Secret modes" so `-g "Secret modes"` picks
 * these only (the BR numbers above belong to the Environment tab spec).
 */
const modeCard = (page: Page, label: 'Gateway' | 'Setup only' | 'Exposed') =>
  form(page).getByRole('radio', { name: new RegExp(`^${label}`) });
const sitesField = (page: Page) => form(page).getByLabel('Sites that need it', { exact: true });
const choiceSelect = (scope: Locator) => scope.getByLabel('How the site takes it');
const pickChoice = (page: Page, label: string) => choiceSelect(form(page)).selectOption({ label });
const openMethods = (page: Page) => form(page).getByText('Limit to some methods').click();
const VALUE = 'test-token-not-real-12';
const savedCount = (page: Page) => replaceButtons(page).count();

async function addHost(page: Page, host: string) {
  await sitesField(page).fill(host);
  await sitesField(page).press('Enter');
}

/** Opens the add form with a Name and a 12-character value filled, and no mode picked. */
async function startForm(page: Page, name: string) {
  await openForm(page);
  await nameField(page).fill(name);
  await valueField(page).fill(VALUE);
}

/** The Gateway form of the BR-12 cases: Gateway picked, How the site takes it left on Bearer token. */
async function startGateway(page: Page, hosts: string[] = []) {
  await startForm(page, 'GW');
  await modeCard(page, 'Gateway').check();
  for (const host of hosts) await addHost(page, host);
}

async function expectSaved(page: Page, name: string) {
  await expect(row(page, name)).toBeVisible();
  await expect(form(page)).toHaveCount(0);
}

async function expectRefused(page: Page, message: string, before: number) {
  await expect(form(page)).toBeVisible();
  await expect(form(page).getByText(message)).toBeVisible();
  await expect(replaceButtons(page)).toHaveCount(before);
  await expect(row(page, 'GW')).toHaveCount(0);
}

test.describe('Secret modes BR-11: the mode is required', () => {
  test('Secret modes BR-11: TC-11.1: Save with no mode shows "Pick how runs get this secret." on the mode group and keeps the Name', async ({
    page,
  }) => {
    await startForm(page, 'API_KEY');
    const before = await savedCount(page);
    await submit(page).click();
    await expect(form(page)).toBeVisible();
    await expect(form(page).getByRole('group', { name: 'How runs get it' })).toContainText(
      'Pick how runs get this secret.',
    );
    await expect(nameField(page)).toHaveValue('API_KEY');
    await expect(replaceButtons(page)).toHaveCount(before);
    await expect(row(page, 'API_KEY')).toHaveCount(0);
  });

  test('Secret modes BR-11: TC-11.2: the cards Gateway, Setup only and Exposed show and none is picked', async ({
    page,
  }) => {
    await openForm(page);
    for (const label of ['Gateway', 'Setup only', 'Exposed'] as const) {
      await expect(modeCard(page, label)).toBeVisible();
      await expect(modeCard(page, label)).not.toBeChecked();
    }
  });

  test('Secret modes BR-11: TC-11.3: E2E_SETUP_KEY with Setup only is added and its row shows "Setup only"', async ({
    page,
  }) => {
    await startForm(page, 'E2E_SETUP_KEY');
    await modeCard(page, 'Setup only').check();
    await submit(page).click();
    await expectSaved(page, 'E2E_SETUP_KEY');
    await expect(item(page, 'E2E_SETUP_KEY').getByText('Setup only', { exact: true })).toBeVisible();
  });

  test('Secret modes BR-11: TC-11.4: DB_PASS with Exposed is added and its row shows "Exposed"', async ({ page }) => {
    await startForm(page, 'DB_PASS');
    await modeCard(page, 'Exposed').check();
    await submit(page).click();
    await expectSaved(page, 'DB_PASS');
    await expect(item(page, 'DB_PASS').getByText('Exposed', { exact: true })).toBeVisible();
  });

  test('Secret modes BR-11: TC-11.5: NPM_TOKEN with Gateway, a host and a header is added and its row shows "Gateway" and the host', async ({
    page,
  }) => {
    // Given: the fixture already holds NPM_TOKEN (a Gateway secret), so remove it first to add it as the case says.
    await open(page);
    await secrets(page).getByRole('button', { name: 'Remove NPM_TOKEN' }).click();
    await page
      .getByRole('dialog', { name: 'Remove NPM_TOKEN?' })
      .getByRole('button', { name: 'Remove secret' })
      .click();
    await expect(row(page, 'NPM_TOKEN')).toHaveCount(0);
    await secrets(page).getByRole('button', { name: 'Add secret' }).click();
    await expect(form(page)).toBeVisible();
    await nameField(page).fill('NPM_TOKEN');
    await valueField(page).fill(VALUE);
    await modeCard(page, 'Gateway').check();
    await addHost(page, 'registry.npmjs.org');
    await expect(choiceSelect(form(page))).toHaveValue('bearer');
    await submit(page).click();
    await expectSaved(page, 'NPM_TOKEN');
    await expect(item(page, 'NPM_TOKEN').getByText('Gateway', { exact: true })).toBeVisible();
    await expect(item(page, 'NPM_TOKEN').getByText('registry.npmjs.org', { exact: true })).toBeVisible();
  });
});

test.describe('Secret modes BR-12: Gateway hosts, attach and methods', () => {
  test('Secret modes BR-12: TC-12.1: no host shows "Add at least one host." on Sites that need it and saves nothing', async ({
    page,
  }) => {
    await startGateway(page);
    const before = await savedCount(page);
    await submit(page).click();
    await expectRefused(page, 'Add at least one host.', before);
    await expect(sitesField(page)).toHaveAccessibleDescription(/Add at least one host\./);
    await expect(valueField(page)).toHaveValue(VALUE);
  });

  test('Secret modes BR-12: TC-12.2: one host api.example.com is saved and the row shows Gateway and the host', async ({
    page,
  }) => {
    await startGateway(page, ['api.example.com']);
    await submit(page).click();
    await expectSaved(page, 'GW');
    await expect(item(page, 'GW').getByText('Gateway', { exact: true })).toBeVisible();
    await expect(item(page, 'GW').getByText('api.example.com', { exact: true })).toBeVisible();
  });

  test('Secret modes BR-12: TC-12.3: ten hosts are saved and the row shows the first host and +9', async ({ page }) => {
    await startGateway(
      page,
      Array.from({ length: 10 }, (_, i) => `h${i + 1}.example.com`),
    );
    await submit(page).click();
    await expectSaved(page, 'GW');
    await expect(item(page, 'GW')).toContainText('h1.example.com +9');
  });

  test('Secret modes BR-12: TC-12.4: eleven hosts show "Use 10 hosts or fewer." on Sites that need it, save nothing and keep the 11 hosts', async ({
    page,
  }) => {
    const hosts = Array.from({ length: 11 }, (_, i) => `h${i + 1}.example.com`);
    await startGateway(page, hosts);
    const before = await savedCount(page);
    await submit(page).click();
    await expectRefused(page, 'Use 10 hosts or fewer.', before);
    for (const host of hosts) await expect(form(page).getByText(host, { exact: true })).toBeVisible();
  });

  test('Secret modes BR-12: TC-12.5: the URL https://api.example.com is added and saved as the host api.example.com', async ({
    page,
  }) => {
    await startGateway(page, ['https://api.example.com']);
    await expect(form(page).getByRole('button', { name: 'Remove label api.example.com' })).toBeVisible();
    await submit(page).click();
    await expectSaved(page, 'GW');
    await expect(item(page, 'GW').getByText('api.example.com', { exact: true })).toBeVisible();
  });

  const hostCases: [string, string, string][] = [
    ['TC-12.6', 'api.example.com/v1', 'Enter the host name without a path.'],
    ['TC-12.7', '*.example.com', 'Enter each host name in full, without *.'],
  ];
  for (const [tc, host, message] of hostCases) {
    test(`Secret modes BR-12: ${tc}: the host ${host} shows "${message}" on Sites that need it and saves nothing`, async ({
      page,
    }) => {
      await startGateway(page, [host]);
      const before = await savedCount(page);
      await submit(page).click();
      await expectRefused(page, message, before);
    });
  }

  test('Secret modes BR-12: TC-12.8: the host registry.example.com:8443 is saved and the row shows it', async ({
    page,
  }) => {
    await startGateway(page, ['registry.example.com:8443']);
    await submit(page).click();
    await expectSaved(page, 'GW');
    await expect(item(page, 'GW').getByText('registry.example.com:8443', { exact: true })).toBeVisible();
  });

  test('Secret modes BR-12: TC-12.9: an empty Header name shows "Enter a header name." on Header name and saves nothing', async ({
    page,
  }) => {
    await startGateway(page, ['api.example.com']);
    const before = await savedCount(page);
    await pickChoice(page, 'Custom');
    await expect(form(page).getByLabel('Header name')).toHaveValue('');
    await submit(page).click();
    await expectRefused(page, 'Enter a header name.', before);
    await expect(form(page).getByLabel('Header name')).toHaveAccessibleDescription(/Enter a header name\./);
  });

  test('Secret modes BR-12: TC-12.10: Header with name Authorization and Prefix Bearer is saved', async ({ page }) => {
    await startGateway(page, ['api.example.com']);
    await pickChoice(page, 'Custom');
    await form(page).getByLabel('Header name').fill('Authorization');
    await form(page).getByLabel('Prefix (optional)').fill('Bearer');
    await submit(page).click();
    await expectSaved(page, 'GW');
  });

  test('Secret modes BR-12: TC-12.11: Basic auth with no user name is saved', async ({ page }) => {
    await startGateway(page, ['api.example.com']);
    await pickChoice(page, 'Basic auth');
    await expect(form(page).getByLabel('User name (optional)')).toHaveValue('');
    await submit(page).click();
    await expectSaved(page, 'GW');
  });

  test('Secret modes BR-12: TC-12.12: Basic auth with user name deploy is saved', async ({ page }) => {
    await startGateway(page, ['api.example.com']);
    await pickChoice(page, 'Basic auth');
    await form(page).getByLabel('User name (optional)').fill('deploy');
    await submit(page).click();
    await expectSaved(page, 'GW');
  });

  test('Secret modes BR-12: TC-12.13: URL parameter with no Parameter name shows "Enter a parameter name." on Parameter name and saves nothing', async ({
    page,
  }) => {
    await startGateway(page, ['api.example.com']);
    const before = await savedCount(page);
    await pickChoice(page, 'URL parameter');
    await form(page).getByLabel('Parameter name').fill('');
    await submit(page).click();
    await expectRefused(page, 'Enter a parameter name.', before);
    await expect(form(page).getByLabel('Parameter name')).toHaveAccessibleDescription(/Enter a parameter name\./);
  });

  test('Secret modes BR-12: TC-12.14: URL parameter with Parameter name key is saved', async ({ page }) => {
    await startGateway(page, ['api.example.com']);
    await pickChoice(page, 'URL parameter');
    await form(page).getByLabel('Parameter name').fill('key');
    await submit(page).click();
    await expectSaved(page, 'GW');
  });

  test('Secret modes BR-12: a lowercase name and a Basic auth user with a colon are refused at their fields', async ({
    page,
  }) => {
    await startGateway(page, ['api.example.com']);
    const before = await savedCount(page);
    await nameField(page).fill('npm_token');
    await pickChoice(page, 'Basic auth');
    await form(page).getByLabel('User name (optional)').fill('a:b');
    await submit(page).click();
    await expectRefused(page, 'Use 256 characters or fewer, without a colon.', before);
    await expect(nameField(page)).toHaveAccessibleDescription(/For Gateway, use capital letters/);
  });

  test('Secret modes BR-12: TC-12.15: GET only under Methods is saved', async ({ page }) => {
    await startGateway(page, ['api.example.com']);
    await openMethods(page);
    await form(page).getByRole('checkbox', { name: 'GET' }).check();
    await submit(page).click();
    await expectSaved(page, 'GW');
  });

  test('Secret modes BR-12: TC-12.16: every Methods box unticked is saved and the help says the value is added for every method', async ({
    page,
  }) => {
    await startGateway(page, ['api.example.com']);
    await openMethods(page);
    await expect(form(page).getByText('Leave all unticked to add the value for every method.')).toBeVisible();
    await expect(form(page).getByRole('checkbox', { checked: true })).toHaveCount(0);
    await submit(page).click();
    await expectSaved(page, 'GW');
  });
});

/*
 * The redesigned Gateway form (issue 666): sites, "How the site takes it", the "Your script sends" line and reopening a
 * saved secret. The mock answers in the browser, so the saved `gateway.attach` is read from the request the form sends.
 */
test.describe('Secret modes: the Gateway form of issue 666', () => {
  const sends = (scope: Locator) => scope.getByText('Your script sends').locator('..');
  const editGw = (page: Page) => secrets(page).getByRole('group', { name: 'Edit GW' });

  async function saveAndExpectAttach(page: Page, attach: object) {
    const created = page.waitForRequest(
      (r) => r.method() === 'POST' && new URL(r.url()).pathname.endsWith('/env-secrets'),
    );
    await submit(page).click();
    expect((await created).postDataJSON()).toHaveProperty('gateway.attach', attach);
    await expectSaved(page, 'GW');
  }

  async function reopen(page: Page) {
    await secrets(page).getByRole('button', { name: 'Edit GW' }).click();
    await expect(editGw(page)).toBeVisible();
    return editGw(page);
  }

  test('Secret modes AC4: Enter adds a typed host as a chip, and a full URL adds only its host and port', async ({
    page,
  }) => {
    await startGateway(page, ['api.example.com', 'https://api.abc.com:8443/v1/items?x=1']);
    await expect(form(page).getByRole('button', { name: /^Remove label / })).toHaveCount(2);
    await expect(form(page).getByRole('button', { name: 'Remove label api.example.com' })).toBeVisible();
    await expect(form(page).getByRole('button', { name: 'Remove label api.abc.com:8443' })).toBeVisible();
    await expect(sitesField(page)).toHaveValue('');
  });

  test('Secret modes AC4: a site typed without Enter is added when the box loses focus and is saved', async ({
    page,
  }) => {
    await startGateway(page, ['api.example.com']);
    await sitesField(page).fill('b.example.com');
    await form(page).getByRole('button', { name: 'Add secret' }).click();
    await expectSaved(page, 'GW');
    await expect(item(page, 'GW')).toContainText('api.example.com +1');
  });

  test('Secret modes AC5: removing one of two repeated sites keeps the other', async ({ page }) => {
    await startGateway(page, ['api.example.com', 'https://api.example.com/v1']);
    const chips = form(page).getByRole('button', { name: 'Remove label api.example.com' });
    await expect(chips).toHaveCount(2);
    await chips.first().click();
    await expect(chips).toHaveCount(1);
  });

  test('Secret modes AC11: ticked methods show in the closed section title after a mode switch', async ({ page }) => {
    await startGateway(page);
    await openMethods(page);
    await form(page).getByRole('checkbox', { name: 'GET', exact: true }).check();
    await modeCard(page, 'Setup only').check();
    await modeCard(page, 'Gateway').check();
    await expect(form(page).getByRole('checkbox', { name: 'GET', exact: true })).toBeHidden();
    await expect(form(page).locator('summary')).toHaveText('Limit to some methods (GET)');
  });

  test('Secret modes AC6: the list has the five choices in order and Bearer token is picked', async ({ page }) => {
    await startGateway(page);
    await expect(choiceSelect(form(page)).locator('option')).toHaveText([
      'Bearer token',
      'API key header',
      'Basic auth',
      'URL parameter',
      'Custom',
    ]);
    await expect(choiceSelect(form(page))).toHaveValue('bearer');
  });

  test('Secret modes AC3, AC12, AC16: the Gateway fields work by keyboard and are kept across a mode switch', async ({
    page,
  }) => {
    const nameHelp = 'Capital letters, digits and _ for Gateway.';
    await startForm(page, 'GW');
    await expect(nameField(page)).toHaveAccessibleDescription('');

    // Value, then its Show value button, then the mode cards.
    await valueField(page).focus();
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    await expect(modeCard(page, 'Gateway')).toBeFocused();
    await page.keyboard.press('Space');
    await expect(modeCard(page, 'Gateway')).toBeChecked();
    await expect(nameField(page)).toHaveAccessibleDescription(nameHelp);

    await page.keyboard.press('Tab');
    await expect(sitesField(page)).toBeFocused();
    await page.keyboard.type('api.example.com');
    await page.keyboard.press('Enter');
    await page.keyboard.press('Tab');
    await expect(choiceSelect(form(page))).toBeFocused();
    // Type-ahead picks an option of a closed select on every platform; the arrow keys open the list on some.
    await page.keyboard.press('b');
    await expect(choiceSelect(form(page))).toHaveValue('basic');

    await page.keyboard.press('Tab');
    const userName = form(page).getByLabel('User name (optional)');
    await expect(userName).toBeFocused();
    await page.keyboard.type('deploy-bot');
    await page.keyboard.press('Tab');
    await expect(form(page).locator('summary')).toBeFocused();
    const get = form(page).getByRole('checkbox', { name: 'GET', exact: true });
    await expect(get).toBeHidden();
    await page.keyboard.press('Enter');
    await expect(get).toBeVisible();
    await page.keyboard.press('Tab');
    await expect(get).toBeFocused();
    await page.keyboard.press('Space');
    await expect(get).toBeChecked();

    await modeCard(page, 'Setup only').check();
    await expect(sitesField(page)).toHaveCount(0);
    await expect(choiceSelect(form(page))).toHaveCount(0);
    await expect(userName).toHaveCount(0);
    await expect(form(page).locator('summary')).toHaveCount(0);
    await expect(nameField(page)).toHaveAccessibleDescription('');

    await modeCard(page, 'Gateway').check();
    await expect(form(page).getByRole('button', { name: 'Remove label api.example.com' })).toBeVisible();
    await expect(choiceSelect(form(page))).toHaveValue('basic');
    await expect(userName).toHaveValue('deploy-bot');
    await openMethods(page);
    await expect(get).toBeChecked();
    await expect(nameField(page)).toHaveAccessibleDescription(nameHelp);
  });

  test('Secret modes AC8: each choice shows only its own boxes, api_key is pre-filled and a bad Header name is refused there', async ({
    page,
  }) => {
    await startGateway(page, ['api.example.com']);
    const userName = form(page).getByLabel('User name (optional)');
    const param = form(page).getByLabel('Parameter name');
    const header = form(page).getByLabel('Header name');
    const prefix = form(page).getByLabel('Prefix (optional)');
    const shown: [string, Locator[]][] = [
      ['Bearer token', []],
      ['API key header', []],
      ['Basic auth', [userName]],
      ['URL parameter', [param]],
      ['Custom', [header, prefix]],
    ];
    for (const [choice, boxes] of shown) {
      await pickChoice(page, choice);
      for (const box of [userName, param, header, prefix]) await expect(box).toHaveCount(boxes.includes(box) ? 1 : 0);
    }
    await pickChoice(page, 'URL parameter');
    await expect(param).toHaveValue('api_key');
    await pickChoice(page, 'Custom');
    await header.fill('bad name');
    const before = await savedCount(page);
    await submit(page).click();
    const message = 'Use a header name like Authorization, without spaces or a colon.';
    await expectRefused(page, message, before);
    await expect(header).toHaveAccessibleDescription(new RegExp(message.replaceAll('.', '\\.')));
  });

  const choiceCases: {
    value: string;
    label: string;
    boxes: [string, string][];
    attach: object;
    line: string;
  }[] = [
    {
      value: 'bearer',
      label: 'Bearer token',
      boxes: [],
      attach: { kind: 'header', name: 'Authorization', scheme: 'Bearer' },
      line: 'Authorization: Bearer $GW',
    },
    {
      value: 'apikey',
      label: 'API key header',
      boxes: [],
      attach: { kind: 'header', name: 'X-API-Key' },
      line: 'X-API-Key: $GW',
    },
    {
      value: 'basic',
      label: 'Basic auth',
      boxes: [['User name (optional)', 'deploy-bot']],
      attach: { kind: 'basic', username: 'deploy-bot' },
      line: 'user deploy-bot, password $GW',
    },
    {
      value: 'query',
      label: 'URL parameter',
      boxes: [['Parameter name', 'token']],
      attach: { kind: 'query', name: 'token' },
      line: 'https://api.example.com/…?token=$GW',
    },
    {
      value: 'custom',
      label: 'Custom',
      boxes: [
        ['Header name', 'X-Abc-Auth'],
        ['Prefix (optional)', 'Token'],
      ],
      attach: { kind: 'header', name: 'X-Abc-Auth', scheme: 'Token' },
      line: 'X-Abc-Auth: Token $GW',
    },
  ];
  for (const { value, label, boxes, attach, line } of choiceCases) {
    test(`Secret modes AC7, AC10, AC13: ${label} shows its "Your script sends" line, saves its attach and reopens on itself`, async ({
      page,
    }) => {
      await startGateway(page, ['api.example.com']);
      await pickChoice(page, label);
      for (const [box, text] of boxes) await form(page).getByLabel(box).fill(text);
      await expect(sends(form(page))).toHaveText(`Your script sends ${line}`);
      await saveAndExpectAttach(page, attach);
      const edit = await reopen(page);
      await expect(choiceSelect(edit)).toHaveValue(value);
      for (const [box, text] of boxes) await expect(edit.getByLabel(box)).toHaveValue(text);
      await expect(sends(edit)).toHaveText(`Your script sends ${line}`);
    });
  }

  test('Secret modes AC13: a header that matches no choice exactly reopens on Custom with its own name and prefix', async ({
    page,
  }) => {
    await startGateway(page, ['api.example.com']);
    await pickChoice(page, 'Custom');
    await form(page).getByLabel('Header name').fill('authorization');
    await form(page).getByLabel('Prefix (optional)').fill('Bearer');
    await saveAndExpectAttach(page, { kind: 'header', name: 'authorization', scheme: 'Bearer' });
    const edit = await reopen(page);
    await expect(choiceSelect(edit)).toHaveValue('custom');
    await expect(edit.getByLabel('Header name')).toHaveValue('authorization');
    await expect(edit.getByLabel('Prefix (optional)')).toHaveValue('Bearer');
  });

  test('Secret modes AC12: moving the saved secret npm_token to Gateway shows the Name rule, focuses it and sends nothing', async ({
    page,
  }) => {
    await startForm(page, 'npm_token');
    await modeCard(page, 'Setup only').check();
    await submit(page).click();
    await expectSaved(page, 'npm_token');

    await secrets(page).getByRole('button', { name: 'Edit npm_token', exact: true }).click();
    const edit = secrets(page).getByRole('group', { name: 'Edit npm_token', exact: true });
    await edit.getByRole('radio', { name: /^Gateway/ }).check();
    await edit.getByLabel('Sites that need it', { exact: true }).fill('api.example.com');
    await edit.getByLabel('Sites that need it', { exact: true }).press('Enter');
    await edit.getByLabel('New value', { exact: true }).fill(VALUE);
    const writes: string[] = [];
    page.on('request', (r) => {
      if (r.method() !== 'GET') writes.push(`${r.method()} ${new URL(r.url()).pathname}`);
    });
    await edit.getByRole('button', { name: 'Save' }).click();

    const name = edit.getByRole('group', { name: 'Name', exact: true });
    await expect(name).toHaveAccessibleDescription(
      'For Gateway, use capital letters, digits and _, starting with a letter.',
    );
    await expect(name).toBeFocused();
    expect(writes).toEqual([]);
  });
});

test.describe('Secret modes BR-13: rows show the mode and the Gateway hosts', () => {
  /** The runner of TC-13.1: a Gateway secret on registry.npmjs.org (NPM_TOKEN), an Exposed one (SENTRY_DSN), plus a Setup only one added here. */
  async function addSetupOnly(page: Page) {
    await openForm(page);
    await nameField(page).fill('E2E_SETUP_KEY');
    await valueField(page).fill(VALUE);
    await modeCard(page, 'Setup only').check();
    await submit(page).click();
    await expectSaved(page, 'E2E_SETUP_KEY');
  }

  test('Secret modes BR-13: TC-13.1: the rows show "Gateway" with registry.npmjs.org, "Setup only" and "Exposed"', async ({
    page,
  }) => {
    await addSetupOnly(page);
    await leaveAndReturn(page);
    await expect(item(page, 'NPM_TOKEN').getByText('Gateway', { exact: true })).toBeVisible();
    await expect(item(page, 'NPM_TOKEN').getByText('registry.npmjs.org', { exact: true })).toBeVisible();
    await expect(item(page, 'E2E_SETUP_KEY').getByText('Setup only', { exact: true })).toBeVisible();
    await expect(item(page, 'SENTRY_DSN').getByText('Exposed', { exact: true })).toBeVisible();
  });

  test('Secret modes BR-13: TC-13.2: a Gateway secret on three hosts shows "Gateway", the first host and +2, and the full list as title text', async ({
    page,
  }) => {
    await startGateway(page, ['a.example.com', 'b.example.com', 'c.example.com']);
    await submit(page).click();
    await expectSaved(page, 'GW');
    await expect(item(page, 'GW').getByText('Gateway', { exact: true })).toBeVisible();
    await expect(item(page, 'GW')).toContainText('a.example.com +2');
    await expect(item(page, 'GW').locator('[title="a.example.com, b.example.com, c.example.com"]')).toBeAttached();
  });

  test('Secret modes BR-13: TC-13.3: the Setup only and Exposed rows show no host', async ({ page }) => {
    await addSetupOnly(page);
    await expect(item(page, 'E2E_SETUP_KEY').locator('[title*="."]')).toHaveCount(0);
    await expect(item(page, 'E2E_SETUP_KEY')).not.toContainText('Hosts:');
    await expect(item(page, 'SENTRY_DSN')).not.toContainText('Hosts:');
    await expect(item(page, 'SENTRY_DSN').locator('[title*=","], [title*="example"]')).toHaveCount(0);
  });

  test('Secret modes BR-13: TC-13.4: a reader with setup:read but not secret:update sees the same labels and hosts and no Add, Edit or Remove', async ({
    page,
  }) => {
    await seedOnboarding(page, 'setupReader');
    await seedLists(page, { setupOnly: ['E2E_SETUP_KEY'] });
    await page.goto(ENV);
    await expect(row(page, 'NPM_TOKEN')).toBeVisible();
    await expect(item(page, 'E2E_SETUP_KEY').getByText('Setup only', { exact: true })).toBeVisible();
    await expect(item(page, 'NPM_TOKEN').getByText('Gateway', { exact: true })).toBeVisible();
    await expect(item(page, 'NPM_TOKEN').getByText('registry.npmjs.org', { exact: true })).toBeVisible();
    await expect(item(page, 'SENTRY_DSN').getByText('Exposed', { exact: true })).toBeVisible();
    await expect(secrets(page).getByRole('button', { name: /^(Add|Edit|Replace|Remove)/ })).toHaveCount(0);
  });
});
