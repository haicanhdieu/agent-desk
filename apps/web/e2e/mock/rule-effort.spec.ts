import { expect, test, type Page } from '@playwright/test';
import { ids } from '../../src/mocks/dto/ids';
import { INVOICER_API, ORG, options, seedAgents, seedProjectSpace } from './mock';

/*
 * The rule form's Effort field (ADR-0111): the levels of the chosen agent kind after
 * Default, disabled with a note for an agent kind with no effort setting, kept across edit and reopen, and a role without
 * rule:update cannot change a rule's effort. `perAgentModels` seeds the invoicer-api agents ("Claude - Personal" is the
 * project default, "OpenCode - No sign-in" has no effort setting). The mock store lives in the page, so a test never
 * reloads after saving.
 */
test.describe.configure({ timeout: 60_000 });

const rulesPage = `/o/${ORG}/p/${INVOICER_API}/desk/spawners`;
const COMMAND = 'code-effort';
const CLAUDE_LEVELS = ['Default', 'low', 'medium', 'high', 'xhigh', 'max'];

const effortSelect = (page: Page) => page.getByLabel('Effort', { exact: true });
const agentSelect = (page: Page) => page.getByLabel('With agent');
const rowOf = (page: Page, command: string) => page.getByRole('button', { name: `Edit spawner /${command}` });

async function openNewRule(page: Page): Promise<void> {
  await page.goto(rulesPage);
  await expect(page.getByRole('heading', { name: 'Spawners', level: 1 })).toBeVisible();
  await page.getByRole('button', { name: 'New spawner' }).click();
  await expect(page.getByRole('heading', { name: 'New spawner' })).toBeVisible();
}

async function createRuleWithEffort(page: Page, effort: string): Promise<void> {
  await openNewRule(page);
  await page.getByRole('textbox', { name: 'Command' }).fill(COMMAND);
  await page.getByRole('combobox', { name: 'Skill', exact: true }).selectOption('code-build');
  await effortSelect(page).selectOption({ label: effort });
  await page.getByRole('button', { name: 'Save spawner' }).click();
  await expect(rowOf(page, COMMAND)).toBeVisible();
}

async function openRule(page: Page): Promise<void> {
  await rowOf(page, COMMAND).click();
  await expect(page.getByRole('heading', { name: 'Edit spawner' })).toBeVisible();
}

test.describe('the Effort field on the rule form', () => {
  test.beforeEach(async ({ page }) => {
    await seedAgents(page, 'perAgentModels');
  });

  test('TC-1.1: a new rule lists Default and the Claude levels, with Default chosen', async ({ page }) => {
    await openNewRule(page);
    await expect(options(effortSelect(page))).toHaveText(CLAUDE_LEVELS);
    await expect(effortSelect(page).locator('option:checked')).toHaveText('Default');
  });

  test('TC-1.2: a rule saved with effort high shows high when it is reopened', async ({ page }) => {
    await createRuleWithEffort(page, 'high');
    await openRule(page);
    await expect(effortSelect(page)).toHaveValue('high');
  });

  test('TC-1.3: editing the effort of a saved rule to low is kept on reopen', async ({ page }) => {
    await createRuleWithEffort(page, 'high');
    await openRule(page);
    await effortSelect(page).selectOption({ label: 'low' });
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(rowOf(page, COMMAND)).toBeVisible();
    await openRule(page);
    await expect(effortSelect(page)).toHaveValue('low');
  });

  test('TC-1.4: switching the agent to OpenCode disables Effort, and the saved rule has no effort', async ({
    page,
  }) => {
    await createRuleWithEffort(page, 'high');
    await openRule(page);
    await expect(effortSelect(page)).toHaveValue('high');
    await agentSelect(page).selectOption({ label: 'OpenCode - No sign-in' });
    await expect(effortSelect(page)).toBeDisabled();
    await expect(page.getByText('This agent has no effort setting; its default applies.')).toBeVisible();
    await page.getByRole('button', { name: 'Save changes' }).click();
    await expect(rowOf(page, COMMAND)).toBeVisible();
    // Back on a Claude agent the field is there again, and the value that OpenCode could not hold was cleared.
    await openRule(page);
    await agentSelect(page).selectOption({ label: 'Claude - Personal' });
    await expect(effortSelect(page).locator('option:checked')).toHaveText('Default');
  });
});

/*
 * BR-42 (spawners spec): Effort follows the agent kind. TC-42.1 and TC-42.7 are TC-1.1 above (the project default agent
 * is the Claude agent); TC-42.4 also keeps TC-1.4.
 */
test.describe('BR-42: Effort follows the agent kind', () => {
  const OPENCODE = 'OpenCode - No sign-in';
  const CLAUDE = 'Claude - Personal';
  const CODEX = 'Codex';
  const NOTE = 'This agent has no effort setting; its default applies.';

  test.beforeEach(async ({ page }) => {
    await seedAgents(page, 'perAgentModels');
  });

  test('TC-42.2: an OpenCode agent disables Effort at Default with the note', async ({ page }) => {
    await openNewRule(page);
    await agentSelect(page).selectOption({ label: OPENCODE });
    await expect(effortSelect(page)).toBeDisabled();
    await expect(effortSelect(page).locator('option:checked')).toHaveText('Default');
    await expect(page.getByText(NOTE)).toBeVisible();
  });

  test('TC-42.3: saved with an OpenCode agent, the spawner reopens with Effort Default, disabled', async ({ page }) => {
    await openNewRule(page);
    await page.getByRole('textbox', { name: 'Command' }).fill(COMMAND);
    await page.getByRole('combobox', { name: 'Skill', exact: true }).selectOption('code-build');
    await agentSelect(page).selectOption({ label: OPENCODE });
    await page.getByRole('button', { name: 'Save spawner' }).click();
    await expect(rowOf(page, COMMAND)).toBeVisible();
    await openRule(page);
    await expect(effortSelect(page)).toBeDisabled();
    await expect(effortSelect(page).locator('option:checked')).toHaveText('Default');
  });

  test('TC-42.4: Claude high, then OpenCode, then Claude again: Effort is Default', async ({ page }) => {
    await openNewRule(page);
    await agentSelect(page).selectOption({ label: CLAUDE });
    await effortSelect(page).selectOption({ label: 'high' });
    await agentSelect(page).selectOption({ label: OPENCODE });
    await expect(effortSelect(page)).toBeDisabled();
    await expect(effortSelect(page).locator('option:checked')).toHaveText('Default');
    await agentSelect(page).selectOption({ label: CLAUDE });
    await expect(effortSelect(page).locator('option:checked')).toHaveText('Default');
  });

  test('TC-42.5: Claude max, then Codex: Effort is cleared and only Codex levels are listed', async ({ page }) => {
    await openNewRule(page);
    await agentSelect(page).selectOption({ label: CLAUDE });
    await effortSelect(page).selectOption({ label: 'max' });
    await agentSelect(page).selectOption({ label: CODEX });
    await expect(effortSelect(page).locator('option:checked')).toHaveText('Default');
    await expect(options(effortSelect(page)).filter({ hasText: /^max$/ })).toHaveCount(0);
    // The list is Codex's own (the seed's effortLevels), after the Default choice.
    await expect(options(effortSelect(page))).toHaveText(['Default', 'low', 'medium', 'high', 'xhigh']);
  });

  test('TC-42.6: Claude high, then Codex (which lists high): Effort stays high and saves', async ({ page }) => {
    await openNewRule(page);
    await page.getByRole('textbox', { name: 'Command' }).fill(COMMAND);
    await page.getByRole('combobox', { name: 'Skill', exact: true }).selectOption('code-build');
    await agentSelect(page).selectOption({ label: CLAUDE });
    await effortSelect(page).selectOption({ label: 'high' });
    await agentSelect(page).selectOption({ label: CODEX });
    await expect(effortSelect(page)).toHaveValue('high');
    await page.getByRole('button', { name: 'Save spawner' }).click();
    await expect(rowOf(page, COMMAND)).toBeVisible();
    await openRule(page);
    await expect(effortSelect(page)).toHaveValue('high');
  });
});

test.describe('a role without rule:update cannot change the effort of a rule', () => {
  for (const [tc, role] of [
    ['TC-2.1', 'viewer'],
    ['TC-2.2', 'member'],
  ] as const) {
    test(`${tc}: a ${role} PATCHing effort high is answered 403`, async ({ page }) => {
      await seedProjectSpace(page, { role });
      await page.goto(`/o/${ORG}/p/${INVOICER_API}/runs`);
      // The mock worker answers /api only once the app has booted; a fetch sent before that reaches the preview server (empty 404).
      await expect(
        page.getByRole('navigation', { name: 'Project menu' }).getByRole('link', { name: /^Runs/ }),
      ).toBeVisible();
      const result = await page.evaluate(async (ruleId) => {
        const patch = await fetch(`/api/rules/${ruleId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ effort: 'high' }),
        });
        return { status: patch.status };
      }, ids.rule.r1);
      expect(result.status).toBe(403);
    });
  }
});
