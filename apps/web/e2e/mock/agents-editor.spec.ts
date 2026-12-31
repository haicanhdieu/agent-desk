import { expect, test, type Locator, type Page, type Request } from '@playwright/test';
import { AGENT_TEST_MESSAGES } from '@agentdesk/contracts';
import { INVOICER_API, ORG, OTHER, options, seedAgents } from './mock';

/*
 * The Add agent form on Connections (ADR-0111, BR-4, BR-5, BR-6, BR-8, BR-9, BR-44, BR-68, BR-69): the plugin is picked in
 * the Add connector choices, which connectors-list.spec.ts proves (TC-9, TC-11), and the form has no provider picker.
 * The "tier1" blocks hold the Gemini CLI and GitHub Copilot CLI choices, fields, test results and required fields
 * (BR-1, BR-3, BR-5, BR-23, BR-25).
 * Cases without a scenario run on the project as seeded (one agent, "Claude"); cases that need several agents use
 * `perAgentModels`, which seeds the seven fixture agents ("Claude - Personal" is the default). The mock store reseeds
 * on every page load, so a test opens the page once and walks by clicks.
 */
test.describe.configure({ timeout: 60_000 });

const agentPage = `/o/${ORG}/p/${INVOICER_API}/desk/connections`;
const TOKEN = 'sk-ant-oat01-e2e-not-a-real-token';

const heading = (page: Page) => page.getByRole('heading', { level: 1, name: 'Connections' });
const list = (page: Page) => page.getByRole('region', { name: 'Connectors list' });
/** The agent rows of the one list (an agent row has an Edit button; the repository and board rows have none). */
const rows = (page: Page) =>
  list(page)
    .getByRole('listitem')
    .filter({ has: page.getByRole('button', { name: /^Edit / }) });
const rowOf = (page: Page, name: string) => rows(page).filter({ has: page.getByText(name, { exact: true }) });
const addPane = (page: Page) => page.getByRole('complementary', { name: 'Add agent' });
const editPane = (page: Page) => page.getByRole('complementary', { name: 'Edit agent' });
const field = (pane: Locator, label: string) => pane.getByLabel(label, { exact: true });
const toast = (page: Page, text: string) => page.getByText(text, { exact: true });

async function open(page: Page): Promise<void> {
  await page.goto(agentPage);
  await expect(heading(page)).toBeVisible();
}

/** The plugin choices name the plugin, where the old pane named its provider. */
const PLUGIN_NAME: Record<string, string> = { 'Claude Code': 'Claude', 'OpenAI Codex': 'Codex', OpenCode: 'OpenCode' };

/** Opens Add connector and picks the plugin of a provider: the agent form opens with the provider fixed. */
async function startAdd(page: Page, provider: string): Promise<Locator> {
  await page.getByRole('button', { name: 'Add connector', exact: true }).click();
  const choices = page.getByRole('complementary');
  await expect(choices).toBeVisible();
  await choices.getByRole('radio', { name: new RegExp(`^${PLUGIN_NAME[provider] ?? provider}`) }).click();
  const pane = addPane(page);
  await expect(pane).toBeVisible();
  return pane;
}

/** A Claude Code add pane with the token typed (the subscription token is the first choice). */
async function claudePane(page: Page, name?: string): Promise<Locator> {
  const pane = await startAdd(page, 'Claude Code');
  if (name !== undefined) await field(pane, 'Name').fill(name);
  await field(pane, 'Subscription token').fill(TOKEN);
  return pane;
}

const save = (pane: Locator) => pane.getByRole('button', { name: 'Save agent' });

/** Every request the page makes, to prove what was and was not sent. */
function logRequests(page: Page): Request[] {
  const seen: Request[] = [];
  page.on('request', (r) => seen.push(r));
  return seen;
}
const apiCalls = (seen: Request[], method: string, path: RegExp) =>
  seen.filter((r) => r.method() === method && path.test(new URL(r.url()).pathname));

/** The built-in agent plugins and the standard model names their manifests list. */
const RUNNABLE = [
  { kind: 'claude', label: 'Claude Code', models: ['opus', 'sonnet', 'haiku'] },
  {
    kind: 'codex',
    label: 'OpenAI Codex',
    models: ['gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.5'],
  },
  {
    kind: 'opencode',
    label: 'OpenCode',
    models: [
      'opencode/big-pickle',
      'opencode/deepseek-v4.1-flash-free',
      'opencode/qwen4-max-free',
      'opencode/nemotron-3.5-super-vl-free',
    ],
  },
] as const;

test.describe('BR-4: the Edit pane names its provider', () => {
  test('TC-4.4: the Edit pane of the Codex agent shows the Codex logo and the provider name', async ({ page }) => {
    await seedAgents(page, 'perAgentModels');
    await open(page);
    await page.getByRole('button', { name: 'Edit Codex', exact: true }).click();
    const pane = editPane(page);
    await expect(pane).toBeVisible();
    const provider = pane.getByText('OpenAI Codex', { exact: true });
    await expect(provider).toBeVisible();
    await expect(provider.locator('..').locator('svg')).toBeVisible();
  });
});

test.describe('BR-5: provider-specific options', () => {
  const ADDRESS_HELP =
    'Optional. Leave empty for Anthropic’s default. Runs get it as ANTHROPIC_BASE_URL. Public https addresses only. Changing it needs the credential again.';

  test('TC-5.1: Claude Code offers a subscription token or API key and an API address with its help', async ({
    page,
  }) => {
    await open(page);
    const pane = await startAdd(page, 'Claude Code');
    const auth = pane.getByRole('radiogroup', { name: 'Authentication' });
    await expect(auth.getByRole('radio')).toHaveText(['Subscription token', 'API key']);
    await expect(field(pane, 'API address')).toBeVisible();
    await expect(pane.getByText(ADDRESS_HELP, { exact: true })).toBeVisible();
  });

  test('TC-5.2: Codex offers a sign-in file or API key, no API address and no ANTHROPIC_BASE_URL', async ({ page }) => {
    await open(page);
    const pane = await startAdd(page, 'OpenAI Codex');
    const auth = pane.getByRole('radiogroup', { name: 'Authentication' });
    await expect(auth.getByRole('radio')).toHaveText(['Sign-in file (auth.json)', 'API key']);
    await expect(pane.getByLabel('API address')).toHaveCount(0);
    await expect(pane).not.toContainText('ANTHROPIC_BASE_URL');
  });

  test('TC-5.3: OpenCode offers a credentials file or an endpoint and key, neither chosen, with the no-login line', async ({
    page,
  }) => {
    await open(page);
    const pane = await startAdd(page, 'OpenCode');
    const auth = pane.getByRole('radiogroup', { name: 'Authentication' });
    await expect(auth.getByRole('radio')).toHaveText(['Credentials file', 'API endpoint and key']);
    await expect(auth.getByRole('radio', { checked: true })).toHaveCount(0);
    await expect(
      pane.getByText(
        'OpenCode works without signing in. Leave the credential empty to use it that way, or add one of these.',
        { exact: true },
      ),
    ).toBeVisible();
    await expect(pane.getByLabel('API address')).toHaveCount(0);
    await expect(pane.getByLabel('API endpoint', { exact: true })).toHaveCount(0);
    await expect(pane.getByText('Model provider')).toHaveCount(0);
    await expect(pane).not.toContainText('ANTHROPIC_BASE_URL');
  });

  test('TC-5.4: OpenCode: the endpoint and key fields show with the endpoint choice and go with a credentials file', async ({
    page,
  }) => {
    await open(page);
    const pane = await startAdd(page, 'OpenCode');
    await pane.getByRole('radio', { name: 'API endpoint and key', exact: true }).click();
    await expect(field(pane, 'API endpoint')).toBeVisible();
    await expect(field(pane, 'API key')).toBeVisible();
    await pane.getByRole('radio', { name: 'Credentials file', exact: true }).click();
    await expect(pane.getByLabel('API endpoint', { exact: true })).toHaveCount(0);
  });

  test('TC-5.6: Max turns is absent in the Add pane, present on a Claude Code Edit pane, absent on Codex', async ({
    page,
  }) => {
    await seedAgents(page, 'perAgentModels');
    await open(page);
    const close = (pane: Locator) => pane.getByRole('button', { name: 'Close', exact: true }).click();
    const added = await startAdd(page, 'Claude Code');
    await expect(added.getByLabel('Max turns')).toHaveCount(0);
    await close(added);
    await expect(addPane(page)).toHaveCount(0);

    await page.getByRole('button', { name: 'Edit Claude - Personal', exact: true }).click();
    await expect(field(editPane(page), 'Max turns')).toBeVisible();
    await close(editPane(page));
    await expect(editPane(page)).toHaveCount(0);

    await page.getByRole('button', { name: 'Edit Codex', exact: true }).click();
    await expect(field(editPane(page), 'Name')).toHaveValue('Codex');
    await expect(editPane(page).getByLabel('Max turns')).toHaveCount(0);
  });
});

test.describe('BR-6: saving a new agent', () => {
  test('TC-6.1: a Claude Code agent with name, label, token and a chosen model is created, credentialed and tested, never patched', async ({
    page,
  }) => {
    const seen = logRequests(page);
    await open(page);
    const pane = await startAdd(page, 'Claude Code');
    await field(pane, 'Name').fill('Claude - Work');
    await field(pane, 'Account label').fill('Work');
    await pane.getByRole('radio', { name: 'Subscription token', exact: true }).click();
    await field(pane, 'Subscription token').fill(TOKEN);
    await field(pane, 'Default model').selectOption('sonnet');
    await save(pane).click();

    await expect(addPane(page)).toHaveCount(0);
    await expect(toast(page, 'Agent saved')).toBeVisible();
    const row = rowOf(page, 'Claude - Work');
    await expect(row).toContainText('sonnet');
    await expect(row).toContainText('Work');

    expect(apiCalls(seen, 'POST', /\/agents$/)).toHaveLength(1);
    expect(apiCalls(seen, 'PUT', /\/agents\/[^/]+\/credential$/)).toHaveLength(1);
    expect(apiCalls(seen, 'POST', /\/agents\/[^/]+\/test$/)).toHaveLength(1);
    expect(seen.filter((r) => r.method() === 'PATCH')).toHaveLength(0);
  });

  test('TC-6.3: choosing no model saves the agent with the provider’s first standard model and sends none', async ({
    page,
  }) => {
    const seen = logRequests(page);
    await open(page);
    const pane = await claudePane(page, 'Claude - No model');
    await save(pane).click();
    await expect(toast(page, 'Agent saved')).toBeVisible();
    // The provider's first standard model, not an empty model.
    await expect(rowOf(page, 'Claude - No model')).toContainText(RUNNABLE[0]?.models[0] ?? 'missing');
    const [create] = apiCalls(seen, 'POST', /\/agents$/);
    expect(create?.postDataJSON()).not.toHaveProperty('model');
  });

  for (const { kind, label, models } of RUNNABLE) {
    test(`TC-6.3 (Add picker, ${kind}): the model picker lists the standard names of ${label}`, async ({ page }) => {
      await open(page);
      const pane = await startAdd(page, label);
      const leading = kind === 'opencode' ? [`${label} default`] : [];
      await expect(options(field(pane, 'Default model'))).toHaveText([...leading, ...models, OTHER]);
    });
  }

  test('TC-6.3 (Add picker): creating with a standard name picked sends it and the row shows it', async ({ page }) => {
    const seen = logRequests(page);
    await open(page);
    const pane = await startAdd(page, 'OpenAI Codex');
    await field(pane, 'Name').fill('Codex - Picked');
    await field(pane, 'auth.json contents').fill('{"tokens":{"access_token":"e2e-not-a-real-token"}}');
    const picked = RUNNABLE[1].models[1];
    await field(pane, 'Default model').selectOption(picked);
    await save(pane).click();
    await expect(toast(page, 'Agent saved')).toBeVisible();
    await expect(rowOf(page, 'Codex - Picked')).toContainText(picked);
    const [create] = apiCalls(seen, 'POST', /\/agents$/);
    expect(create?.postDataJSON()).toMatchObject({ model: picked });
  });
});

test.describe('BR-8: name and label length', () => {
  test('TC-8.1: an empty name shows a field error, keeps the pane open and adds no row', async ({ page }) => {
    await open(page);
    const pane = await claudePane(page);
    await save(pane).click();
    await expect(field(pane, 'Name')).toHaveAttribute('aria-invalid', 'true');
    await expect(addPane(page)).toBeVisible();
    await expect(rows(page)).toHaveCount(1);
  });

  test('TC-8.2: a name of only spaces shows a field error and adds no row', async ({ page }) => {
    await open(page);
    const pane = await claudePane(page, '   ');
    await save(pane).click();
    await expect(field(pane, 'Name')).toHaveAttribute('aria-invalid', 'true');
    await expect(rows(page)).toHaveCount(1);
  });

  test('TC-8.3: a name of 256 characters is saved and listed', async ({ page }) => {
    await open(page);
    const name = 'a'.repeat(256);
    const pane = await claudePane(page, name);
    await save(pane).click();
    await expect(toast(page, 'Agent saved')).toBeVisible();
    await expect(rows(page)).toHaveCount(2);
    await expect(rowOf(page, name)).toBeVisible();
  });

  test('TC-8.4: a name of 257 characters shows a field error and adds no row', async ({ page }) => {
    await open(page);
    const pane = await claudePane(page, 'a'.repeat(257));
    await save(pane).click();
    await expect(field(pane, 'Name')).toHaveAttribute('aria-invalid', 'true');
    await expect(addPane(page)).toBeVisible();
    await expect(rows(page)).toHaveCount(1);
  });

  test('TC-8.5: an account label of 256 characters is saved', async ({ page }) => {
    await open(page);
    const pane = await claudePane(page, 'Label 256');
    const label = 'b'.repeat(256);
    await field(pane, 'Account label').fill(label);
    await save(pane).click();
    await expect(toast(page, 'Agent saved')).toBeVisible();
    await expect(rowOf(page, 'Label 256')).toContainText(label);
  });

  test('TC-8.6: an account label of 257 characters shows a field error and adds no row', async ({ page }) => {
    await open(page);
    const pane = await claudePane(page, 'Label 257');
    await field(pane, 'Account label').fill('b'.repeat(257));
    await save(pane).click();
    await expect(field(pane, 'Account label')).toHaveAttribute('aria-invalid', 'true');
    await expect(addPane(page)).toBeVisible();
    await expect(rows(page)).toHaveCount(1);
  });
});

test.describe('BR-9: duplicate name', () => {
  test.beforeEach(async ({ page }) => {
    await seedAgents(page, 'perAgentModels');
  });

  test('TC-9.1: a name used in another case shows the duplicate error under Name and adds no row', async ({ page }) => {
    await open(page);
    const pane = await claudePane(page, 'claude - personal');
    await save(pane).click();
    await expect(pane.getByText('An agent with this name already exists.', { exact: true })).toBeVisible();
    await expect(field(pane, 'Name')).toHaveAttribute('aria-invalid', 'true');
    await expect(addPane(page)).toBeVisible();
    await expect(rows(page)).toHaveCount(7);
  });

  test('TC-9.2: a new name is saved and listed', async ({ page }) => {
    await open(page);
    const pane = await claudePane(page, 'Claude - Personal 2');
    await save(pane).click();
    await expect(toast(page, 'Agent saved')).toBeVisible();
    await expect(rows(page)).toHaveCount(8);
    await expect(rowOf(page, 'Claude - Personal 2')).toBeVisible();
  });

  test('TC-9.3: editing only the label of an agent is not a duplicate of its own name', async ({ page }) => {
    await open(page);
    await page.getByRole('button', { name: 'Edit Claude - Personal', exact: true }).click();
    const pane = editPane(page);
    await field(pane, 'Account label').fill('Home');
    await save(pane).click();
    await expect(toast(page, 'Agent saved')).toBeVisible();
    await expect(editPane(page)).toHaveCount(0);
    await expect(rowOf(page, 'Claude - Personal')).toContainText('Home');
  });
});

test.describe('BR-44: no run limits in the editor', () => {
  const LIMIT_FIELDS = /run time limit|keep paused|keep finished|pause idle|automatic resume/i;

  test('TC-44.1: no Add pane (any provider) and no Claude Code Edit pane shows a run limit field', async ({ page }) => {
    await seedAgents(page, 'perAgentModels');
    await open(page);
    for (const { label } of RUNNABLE) {
      const pane = await startAdd(page, label);
      await expect(field(pane, 'Name')).toBeVisible();
      await expect(pane.getByLabel(LIMIT_FIELDS)).toHaveCount(0);
      await expect(pane.getByText(LIMIT_FIELDS)).toHaveCount(0);
      await pane.getByRole('button', { name: 'Close', exact: true }).click();
      await expect(addPane(page)).toHaveCount(0);
    }
    await page.getByRole('button', { name: 'Edit Claude - Personal', exact: true }).click();
    const pane = editPane(page);
    await expect(field(pane, 'Name')).toHaveValue('Claude - Personal');
    await expect(pane.getByLabel(LIMIT_FIELDS)).toHaveCount(0);
    await expect(pane.getByText(LIMIT_FIELDS)).toHaveCount(0);
  });
});

test.describe('BR-68: OpenCode with no login', () => {
  test('TC-68.1: an OpenCode agent with nothing picked is saved as "No credential", "OpenCode . No sign-in", with no warning', async ({
    page,
  }) => {
    await open(page);
    const pane = await startAdd(page, 'OpenCode');
    await field(pane, 'Name').fill('OpenCode - Free');
    await save(pane).click();
    await expect(toast(page, 'Agent saved')).toBeVisible();
    const row = rowOf(page, 'OpenCode - Free');
    await expect(row).toContainText('No credential');
    await expect(row).toContainText('OpenCode . No sign-in');
    await expect(row).not.toContainText('Needs credential');
    await expect(row).not.toContainText(/has no working credential/i);
  });
});

test.describe('BR-69: OpenCode endpoint and key together', () => {
  test('TC-69.1: only an endpoint shows "Enter the API key for this endpoint." under the key and saves nothing', async ({
    page,
  }) => {
    const seen = logRequests(page);
    await open(page);
    const pane = await startAdd(page, 'OpenCode');
    await field(pane, 'Name').fill('OpenCode - Half');
    await pane.getByRole('radio', { name: 'API endpoint and key', exact: true }).click();
    await field(pane, 'API endpoint').fill('https://llm.harbor-labs.com/v1');
    await save(pane).click();
    await expect(pane.getByText('Enter the API key for this endpoint.', { exact: true })).toBeVisible();
    await expect(field(pane, 'API key')).toHaveAttribute('aria-invalid', 'true');
    await expect(field(pane, 'API key')).toHaveAccessibleDescription(/Enter the API key for this endpoint\./);
    await expect(rows(page)).toHaveCount(1);
    expect(apiCalls(seen, 'POST', /\/agents$/)).toHaveLength(0);
    expect(apiCalls(seen, 'PUT', /\/credential$/)).toHaveLength(0);
  });

  test('TC-69.2: only a key shows "Enter the API endpoint for this key." under the endpoint and saves nothing', async ({
    page,
  }) => {
    const seen = logRequests(page);
    await open(page);
    const pane = await startAdd(page, 'OpenCode');
    await field(pane, 'Name').fill('OpenCode - Half');
    await pane.getByRole('radio', { name: 'API endpoint and key', exact: true }).click();
    await field(pane, 'API key').fill('e2e-not-a-real-key');
    await save(pane).click();
    await expect(pane.getByText('Enter the API endpoint for this key.', { exact: true })).toBeVisible();
    await expect(field(pane, 'API endpoint')).toHaveAttribute('aria-invalid', 'true');
    await expect(field(pane, 'API endpoint')).toHaveAccessibleDescription(/Enter the API endpoint for this key\./);
    await expect(rows(page)).toHaveCount(1);
    expect(apiCalls(seen, 'POST', /\/agents$/)).toHaveLength(0);
    expect(apiCalls(seen, 'PUT', /\/credential$/)).toHaveLength(0);
  });

  test('TC-69.3: a pasted credentials file with newlines is sent as valid JSON with no baseUrl; the row reads "OpenCode . Credentials file" and "Not checkable"', async ({
    page,
  }) => {
    const seen = logRequests(page);
    await open(page);
    const pane = await startAdd(page, 'OpenCode');
    await field(pane, 'Name').fill('OpenCode - File');
    await pane.getByRole('radio', { name: 'Credentials file', exact: true }).click();
    const file =
      '[\n  {\n    "id": "e2e",\n    "integrationID": "anthropic",\n    "active": true,\n    "value": { "type": "key", "key": "e2e-not-a-real-key" }\n  }\n]';
    await field(pane, 'Credentials file').fill(file);
    await save(pane).click();
    await expect(toast(page, 'Agent saved')).toBeVisible();
    const [put] = apiCalls(seen, 'PUT', /\/agents\/[^/]+\/credential$/);
    const body: unknown = put?.postDataJSON();
    expect(body).toMatchObject({ type: 'auth_json' });
    expect(body).not.toHaveProperty('baseUrl');
    const value: unknown = body !== null && typeof body === 'object' && 'value' in body ? body.value : undefined;
    expect(typeof value === 'string' && JSON.parse(value)).toEqual([
      { id: 'e2e', integrationID: 'anthropic', active: true, value: { type: 'key', key: 'e2e-not-a-real-key' } },
    ]);
    const row = rowOf(page, 'OpenCode - File');
    await expect(row).toContainText('OpenCode . Credentials file');
    await expect(row).toContainText('Not checkable');
  });

  test('TC-69.3: with "Credentials file" no endpoint field is offered', async ({ page }) => {
    await open(page);
    const pane = await startAdd(page, 'OpenCode');
    await pane.getByRole('radio', { name: 'Credentials file', exact: true }).click();
    await expect(pane.getByLabel('API endpoint', { exact: true })).toHaveCount(0);
    await expect(pane.getByLabel('API address')).toHaveCount(0);
  });
});

/* BR-33: a deployment that runs can't use a sign-in file on (`credentialTypes[].runsRefused`). */
test.describe('refused sign-in types', () => {
  const REFUSED = "Runs can't use this sign-in type here yet. Pick another, or ask your operator to allow it.";
  const MARKER = "Runs can't use this";
  const radio = (pane: Locator, name: string) => pane.getByRole('radio', { name });

  async function openScenario(page: Page, scenario: Parameters<typeof seedAgents>[1]): Promise<void> {
    await seedAgents(page, scenario);
    await open(page);
  }

  for (const [tc, provider, type] of [
    ['TC-33.1', 'OpenAI Codex', 'Sign-in file (auth.json)'],
    ['TC-33.7', 'OpenCode', 'Credentials file'],
  ] as const) {
    test(`${tc} adding ${provider}: the sign-in file is disabled with its reason and another type is picked`, async ({
      page,
    }) => {
      await openScenario(page, 'signInRefused');
      const pane = await startAdd(page, provider);
      await expect(radio(pane, type)).toHaveAttribute('aria-disabled', 'true');
      await expect(radio(pane, type)).not.toBeChecked();
      await expect(pane.getByText(REFUSED)).toBeVisible();
    });
  }

  test('TC-33.2 an agent plugin whose only type is refused says why and cannot be saved', async ({ page }) => {
    await openScenario(page, 'signInRefusedOnly');
    const pane = await startAdd(page, 'OpenAI Codex');
    await expect(pane.getByText(REFUSED)).toBeVisible();
    await expect(pane.getByRole('button', { name: 'Save agent' })).toBeDisabled();
  });

  test('TC-33.3 and TC-33.4 a saved sign-in file is marked, and Replace offers only allowed types', async ({
    page,
  }) => {
    await openScenario(page, 'signInRefused');
    await expect(rowOf(page, 'Codex').getByText(MARKER).first()).toBeVisible();
    await page.getByRole('button', { name: 'Edit Codex', exact: true }).click();
    const pane = editPane(page);
    await expect(pane.getByText(MARKER).first()).toBeVisible();
    await pane.getByRole('button', { name: 'Replace', exact: true }).click();
    await expect(radio(pane, 'Sign-in file (auth.json)')).toHaveAttribute('aria-disabled', 'true');
    await expect(radio(pane, 'API key')).toBeChecked();
  });

  test('TC-33.5 with the operator opt-in there is no marker and the sign-in file can be picked', async ({ page }) => {
    await openScenario(page, 'signInAllowed');
    await expect(rowOf(page, 'Codex')).toBeVisible();
    await expect(page.getByText(MARKER)).toHaveCount(0);
    const pane = await startAdd(page, 'OpenAI Codex');
    await expect(radio(pane, 'Sign-in file (auth.json)')).not.toHaveAttribute('aria-disabled', 'true');
  });

  test('TC-33.6 a disabled plugin reads Unavailable, not the sign-in marker', async ({ page }) => {
    await openScenario(page, 'signInRefusedCodexOff');
    // A row whose plugin is off is View only, so `rowOf` (rows with Edit) does not find it.
    const row = list(page)
      .getByRole('listitem')
      .filter({ has: page.getByText('Codex', { exact: true }) });
    await expect(row.getByText('Unavailable')).toBeVisible();
    await expect(row.getByText(MARKER)).toHaveCount(0);
  });
});

const GEMINI_SAVED = 'It is saved write-only and never shown again.';
const GEMINI_FIELDS = {
  'API key': {
    label: 'API key',
    help: `Create a key in Google AI Studio. Billed by Google to the project that owns the key. ${GEMINI_SAVED}`,
  },
  'Vertex AI': {
    label: 'Google Cloud API key',
    help: `Paste a Google Cloud API key that can use Vertex AI. Billed to the Google Cloud project that owns the key. ${GEMINI_SAVED}`,
  },
  'Sign-in file': {
    label: 'oauth_creds.json contents',
    help: `Paste the oauth_creds.json file Gemini CLI writes when you sign in with Google. It works only with a Gemini Code Assist Standard or Enterprise licence. Also add GOOGLE_CLOUD_PROJECT as a project variable. ${GEMINI_SAVED}`,
  },
} as const;
type GeminiChoice = keyof typeof GEMINI_FIELDS;
const GEMINI_CHOICES: GeminiChoice[] = ['API key', 'Vertex AI', 'Sign-in file'];
const geminiChoice = (pane: Locator, name: GeminiChoice) =>
  pane.getByRole('radiogroup', { name: 'Authentication' }).getByRole('radio', { name, exact: true });
/** The credential's value field: a choice's radio may carry the same name ("API key"). */
const valueField = (pane: Locator, label: string) =>
  pane.locator('input:not([type="radio"]), textarea').and(pane.getByLabel(label, { exact: true }));

/** Only the fields of `choice` are on the form. */
async function expectOnlyFieldOf(pane: Locator, choice: GeminiChoice): Promise<void> {
  for (const name of GEMINI_CHOICES) {
    await expect(valueField(pane, GEMINI_FIELDS[name].label)).toHaveCount(name === choice ? 1 : 0);
  }
  await expect(pane.getByText(GEMINI_FIELDS[choice].help, { exact: true })).toBeVisible();
}

test.describe('tier1 BR-1: Gemini CLI is a choice in Add connector', () => {
  test('TC-1.2: the choice shows the Gemini CLI logo and name, and picking it opens its agent form', async ({
    page,
  }) => {
    await open(page);
    await page.getByRole('button', { name: 'Add connector', exact: true }).click();
    const choice = page.getByRole('complementary').getByRole('radio', { name: /^Gemini CLI/ });
    // The name and the logo are in the radio's label, not in the input itself.
    const card = page
      .getByRole('complementary')
      .locator('label')
      .filter({ has: page.getByRole('radio', { name: /^Gemini CLI/ }) });
    await expect(card).toContainText('Gemini CLI');
    // The start of the Gemini mark, as in TC-1.1: a monogram or another vendor's mark does not match.
    await expect(card.locator('svg path[d^="M16.793 10.358"]')).toBeVisible();
    await choice.click();
    await expect(addPane(page).getByText('Gemini CLI', { exact: true }).first()).toBeVisible();
    await expect(geminiChoice(addPane(page), 'API key')).toBeVisible();
  });
});

test.describe('tier1 BR-3: the three credential choices of Gemini CLI', () => {
  test('TC-3.1: three choices with "API key" preselected, its field and help, and no address field', async ({
    page,
  }) => {
    await open(page);
    const pane = await startAdd(page, 'Gemini CLI');
    const auth = pane.getByRole('radiogroup', { name: 'Authentication' });
    await expect(auth.getByRole('radio')).toHaveText(GEMINI_CHOICES);
    await expect(geminiChoice(pane, 'API key')).toBeChecked();
    await expectOnlyFieldOf(pane, 'API key');
    await expect(pane.getByLabel('API address')).toHaveCount(0);
    await expect(pane.getByLabel('API endpoint')).toHaveCount(0);
  });

  test('TC-3.2: "Vertex AI" shows only its field and help, with no project ID or region field', async ({ page }) => {
    await open(page);
    const pane = await startAdd(page, 'Gemini CLI');
    await geminiChoice(pane, 'Vertex AI').click();
    await expectOnlyFieldOf(pane, 'Vertex AI');
    await expect(pane.getByLabel(/project id|region/i)).toHaveCount(0);
  });

  test('TC-3.3: "Sign-in file" shows only the oauth_creds.json contents field and its help', async ({ page }) => {
    await open(page);
    const pane = await startAdd(page, 'Gemini CLI');
    await geminiChoice(pane, 'Sign-in file').click();
    await expectOnlyFieldOf(pane, 'Sign-in file');
  });

  test('TC-3.4: back to "API key", only the API key field shows', async ({ page }) => {
    await open(page);
    const pane = await startAdd(page, 'Gemini CLI');
    await geminiChoice(pane, 'Sign-in file').click();
    await expectOnlyFieldOf(pane, 'Sign-in file');
    await geminiChoice(pane, 'API key').click();
    await expectOnlyFieldOf(pane, 'API key');
  });

  test('TC-3.5: at 390px wide all three choices still show', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await open(page);
    const pane = await startAdd(page, 'Gemini CLI');
    for (const name of GEMINI_CHOICES) await expect(geminiChoice(pane, name)).toBeVisible();
  });
});

/*
 * The mock test route answers by scenario and keeps the answer on the agent, as the API does: `testRejected` refuses,
 * with no scenario a key is accepted. A Vertex AI key and a sign-in file are never checkable.
 */
test.describe('tier1 BR-5: Test connection results of a Gemini CLI agent', () => {
  const SIGN_IN_FILE = '{"access_token":"e2e-not-a-real-token","refresh_token":"e2e-not-a-real-refresh"}';
  const cases = [
    ['TC-5.1', 'API key', 'e2e-not-a-real-key', undefined, 'Ready', 'ok'],
    ['TC-5.2', 'API key', 'e2e-wrong-key', 'testRejected', 'Credential rejected', 'rejected'],
    ['TC-5.5', 'Vertex AI', 'e2e-not-a-real-key', undefined, 'Not checkable', 'unsupported'],
    ['TC-5.6', 'Sign-in file', SIGN_IN_FILE, undefined, 'Not checkable', 'unsupported'],
  ] as const;

  for (const [tc, choice, value, scenario, word, status] of cases) {
    test(`${tc}: a Gemini CLI agent with "${choice}" reads "${word}" after Test connection`, async ({ page }) => {
      if (scenario !== undefined) await seedAgents(page, scenario);
      const seen = logRequests(page);
      await open(page);
      const pane = await startAdd(page, 'Gemini CLI');
      const name = `Gemini - ${tc}`;
      await field(pane, 'Name').fill(name);
      await geminiChoice(pane, choice).click();
      await valueField(pane, GEMINI_FIELDS[choice].label).fill(value);
      await save(pane).click();
      await expect(addPane(page)).toHaveCount(0);
      const row = rowOf(page, name);
      // A person scrolls a low row into view before opening its menu; a scroll after the click would close the menu.
      await row.scrollIntoViewIfNeeded();
      await page.getByRole('button', { name: `Actions for ${name}`, exact: true }).click();
      const tests = () => apiCalls(seen, 'POST', /\/agents\/[^/]+\/test$/).length;
      const before = tests();
      await page.getByRole('button', { name: 'Test connection', exact: true }).click();
      // The toast is the answer to this press: the row may already read the word.
      const notices = page.getByRole('region', { name: 'Notifications' }).getByRole('status');
      await expect(notices.filter({ hasText: AGENT_TEST_MESSAGES[status] })).toContainText(name);
      expect(tests()).toBe(before + 1);
      await expect(row).toContainText(word);
      if (word !== 'Not checkable') await expect(row).not.toContainText('Not checkable');
    });
  }
});

const COPILOT = 'GitHub Copilot CLI';
const COPILOT_CHOICES = ['GitHub token', 'API endpoint and key'];
const COPILOT_ENDPOINT = 'https://llm.harbor-labs.com/v1';
const COPILOT_ENDPOINT_HELP =
  'Must be an OpenAI-compatible chat-completions endpoint on public https. The model must support tool calling and streaming.';
const copilotChoice = (pane: Locator, name: string) =>
  pane.getByRole('radiogroup', { name: 'Authentication' }).getByRole('radio', { name, exact: true });
const endpointField = (pane: Locator) => field(pane, 'API endpoint');
/** A model typed under "Other model…", which an own endpoint starts on. */
const typedModel = (pane: Locator) => pane.getByLabel('Model name');

/** A Copilot add pane on "API endpoint and key" with its name, address and key filled in, and no model yet. */
async function copilotEndpointPane(page: Page, name: string): Promise<Locator> {
  const pane = await startAdd(page, COPILOT);
  await field(pane, 'Name').fill(name);
  await copilotChoice(pane, 'API endpoint and key').click();
  await endpointField(pane).fill(COPILOT_ENDPOINT);
  await valueField(pane, 'API key').fill('e2e-not-a-real-key');
  return pane;
}

test.describe('tier1 BR-23: the two credential choices of GitHub Copilot CLI', () => {
  test('TC-23.1: two choices with "GitHub token" preselected, its value field, and no address field', async ({
    page,
  }) => {
    await open(page);
    const pane = await startAdd(page, COPILOT);
    const auth = pane.getByRole('radiogroup', { name: 'Authentication' });
    await expect(auth.getByRole('radio')).toHaveText(COPILOT_CHOICES);
    await expect(copilotChoice(pane, 'GitHub token')).toBeChecked();
    await expect(valueField(pane, 'GitHub token')).toBeVisible();
    await expect(endpointField(pane)).toHaveCount(0);
    await expect(pane.getByLabel('API address')).toHaveCount(0);
  });

  test('TC-23.2: "API endpoint and key" shows the address field with its help and the "API key" field', async ({
    page,
  }) => {
    await open(page);
    const pane = await startAdd(page, COPILOT);
    await copilotChoice(pane, 'API endpoint and key').click();
    await expect(endpointField(pane)).toBeVisible();
    await expect(pane.getByText(COPILOT_ENDPOINT_HELP, { exact: true })).toBeVisible();
    await expect(valueField(pane, 'API key')).toBeVisible();
  });

  test('TC-23.3: back to "GitHub token", the address field is gone', async ({ page }) => {
    await open(page);
    const pane = await startAdd(page, COPILOT);
    await copilotChoice(pane, 'API endpoint and key').click();
    await expect(endpointField(pane)).toBeVisible();
    await copilotChoice(pane, 'GitHub token').click();
    await expect(endpointField(pane)).toHaveCount(0);
  });
});

test.describe('tier1 BR-25: an own endpoint needs a model', () => {
  test('TC-25.5: saving with the model empty is refused on the model field, and no agent is added', async ({
    page,
  }) => {
    const seen = logRequests(page);
    await open(page);
    const pane = await copilotEndpointPane(page, 'Copilot - No model');
    await expect(typedModel(pane)).toHaveValue('');
    await save(pane).click();
    await expect(pane.getByText('Enter the model your endpoint serves.', { exact: true })).toBeVisible();
    await expect(typedModel(pane)).toHaveAttribute('aria-invalid', 'true');
    await expect(pane).toBeVisible();
    expect(apiCalls(seen, 'POST', /\/agents$/)).toHaveLength(0);
    await expect(rowOf(page, 'Copilot - No model')).toHaveCount(0);
  });
});

/* The mock test route answers by scenario, as for the Gemini CLI cases above. */
test.describe('tier1 BR-5: Test connection results of a GitHub Copilot CLI agent', () => {
  const cases = [
    ['TC-5.3', 'API endpoint and key', undefined, 'Ready'],
    ['TC-5.4', 'API endpoint and key', 'testUnreachable', "Can't reach address"],
    ['TC-5.7', 'GitHub token', undefined, 'Not checkable'],
  ] as const;

  for (const [tc, choice, scenario, word] of cases) {
    test(`${tc}: a GitHub Copilot CLI agent with "${choice}" reads "${word}" after Test connection`, async ({
      page,
    }) => {
      if (scenario !== undefined) await seedAgents(page, scenario);
      await open(page);
      const name = `Copilot - ${tc}`;
      let pane: Locator;
      if (choice === 'API endpoint and key') {
        pane = await copilotEndpointPane(page, name);
        await typedModel(pane).fill('my-model-a');
      } else {
        pane = await startAdd(page, COPILOT);
        await field(pane, 'Name').fill(name);
        await valueField(pane, 'GitHub token').fill('e2e-not-a-real-token');
      }
      await save(pane).click();
      await expect(addPane(page)).toHaveCount(0);
      const row = rowOf(page, name);
      // A person scrolls a low row into view before opening its menu; a scroll after the click would close the menu.
      await row.scrollIntoViewIfNeeded();
      await page.getByRole('button', { name: `Actions for ${name}`, exact: true }).click();
      await page.getByRole('button', { name: 'Test connection', exact: true }).click();
      await expect(row).toContainText(word);
      if (word !== 'Not checkable') await expect(row).not.toContainText('Not checkable');
    });
  }
});
