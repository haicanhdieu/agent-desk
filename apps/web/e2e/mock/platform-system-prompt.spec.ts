import { expect, test, type Locator, type Page } from '@playwright/test';
import type { PromptPurpose } from '@agentdesk/contracts';
import type { MockLists } from '../../src/mocks/msw/e2eLists';
import { PROMPT_TEMPLATE_SCENARIO_KEY, type PromptTemplateScenario } from '../../src/mocks/msw/promptTemplateScenarios';
import { customTemplateText } from '../../src/mocks/dto/promptTemplates';
import { DEFAULT_PROMPT, DEFAULT_PROMPT_LINES, DEFAULT_SCHEDULE_PROMPT, filledSchedulePrompt } from '../ticket-prompt';
import {
  answerJson,
  keepPromptTemplates,
  openSideMenu,
  seedLists,
  seedPlatform,
  SESSION_MOCK_NOW,
  useMockPromptTemplateScenario as seedPromptTemplates,
} from './mock';

/*
 * The System prompt page (ADR-0111): one tab per trigger type, "By command" (the Ticket-execution prompt) and
 * "Scheduled" (the Scheduled-run prompt). Cases titled `#750 TC-…` are those of the trigger type prompts spec; the
 * others (ADR-0111, mock cases: TC-2.1, TC-2.2,
 * TC-3.1, TC-3.2, TC-5.1 to TC-5.6, TC-6.1 to TC-6.5, TC-7.1, TC-7.2, TC-8.1 to TC-8.3, TC-9.1 to TC-9.3, TC-10.1 to
 * TC-10.3, TC-10.5, TC-11.1, TC-11.2, TC-12.1 to TC-12.7) cover the By command tab.
 *
 * Every test seeds the platform scenario and the prompt template scenario (mock.ts `useMockPromptTemplateScenario`)
 * before its first goto, with a clock fixed at SESSION_MOCK_NOW. `default` has no saved template; `customized` starts with
 * one row. The mock store lives in the page, so a reload starts it again from the scenario (TC-12.2 carries a restore over
 * its reload with `keepRestoreAcrossReload`). The `#750` cases that start with saved texts or reload use
 * `keepPromptTemplates`, which keeps the rows over a reload.
 */
test.describe.configure({ timeout: 60_000 });
test.use({ timezoneId: 'UTC', locale: 'en-US' });

const PAGE_PATH = '/platform/system-prompt';
const TICKET = '{{ticket_url}}';
const REPO = '{{repository}}';
const ARGS = '{{user_args}}';
const ALL_THREE = `${TICKET} ${REPO} ${ARGS}`;
const MAX = 8000;

async function open(
  page: Page,
  scenario: PromptTemplateScenario = 'default',
  opts: { path?: string; lists?: MockLists; saved?: Partial<Record<PromptPurpose, string>> } = {},
): Promise<void> {
  await page.clock.install({ time: new Date(SESSION_MOCK_NOW) });
  await seedPlatform(page, 'platformAdminOrgs');
  await seedPromptTemplates(page, scenario);
  if (opts.lists) await seedLists(page, opts.lists);
  if (opts.saved) await keepPromptTemplates(page, opts.saved);
  await page.goto(opts.path ?? PAGE_PATH);
}

/** A valid text of exactly `length` characters. */
const textOf = (length: number): string => ALL_THREE + 'x'.repeat(length - ALL_THREE.length);

const editor = (page: Page): Locator => page.getByLabel('System prompt template');
const save = (page: Page): Locator => page.getByRole('button', { name: 'Save', exact: true });
const previewButton = (page: Page): Locator => page.getByRole('button', { name: /^Preview|Previewing/ });
const restoreButton = (page: Page): Locator => page.getByRole('button', { name: 'Restore default', exact: true });
const TICKET_CARD = 'Ticket-execution prompt';
const SCHEDULE_CARD = 'Scheduled-run prompt';
const CARD_OF = { 'By command': TICKET_CARD, Scheduled: SCHEDULE_CARD } as const;
type TabName = keyof typeof CARD_OF;
const card = (page: Page, region: string): Locator => page.getByRole('region', { name: region });
const tag = (page: Page, region: string): Locator => card(page, region).locator('span').first();
/** A tab by its whole accessible name, "Unsaved" mark included. */
const tab = (page: Page, name: string): Locator => page.getByRole('tab', { name, exact: true });
const tabList = (page: Page): Locator => page.getByRole('tablist', { name: 'Prompt type' });
const fieldError = (page: Page): Locator => page.getByRole('alert');
const restoredToast = (page: Page): Locator => page.getByText('Default prompt restored', { exact: true });
const placeholders = (page: Page): Locator => page.getByRole('region', { name: 'Placeholders' });
const previewArea = (page: Page): Locator => page.getByRole('region', { name: 'Preview' });
const restoreDialog = (page: Page): Locator => page.getByRole('dialog', { name: 'Restore the default prompt?' });
const savedToast = (page: Page): Locator => page.getByText('System prompt saved', { exact: true });
const saveFailedBanner = (page: Page): Locator => page.getByText('Could not save. Nothing was applied.');
const rowOf = (page: Page, token: string): Locator =>
  placeholders(page).getByRole('listitem').filter({ hasText: token });

async function loaded(page: Page): Promise<void> {
  await expect(editor(page)).toBeVisible();
}

/** Presses a tab, marked or not, and waits for its prompt. */
async function openTab(page: Page, name: TabName): Promise<void> {
  await page.getByRole('tab', { name: new RegExp(`^${name}( Unsaved)?$`) }).click();
  await expect(card(page, CARD_OF[name])).toBeVisible();
}

async function reloadOn(page: Page, name: TabName): Promise<void> {
  await page.reload();
  await openTab(page, name);
}

/** The tab shows this text with this Default or Customized mark. */
async function expectPrompt(page: Page, name: TabName, text: string, mark: 'Default' | 'Customized'): Promise<void> {
  await expect(editor(page)).toHaveValue(text);
  await expect(tag(page, CARD_OF[name])).toHaveText(mark);
}

async function saveAndWait(page: Page): Promise<void> {
  await save(page).click();
  await expect(savedToast(page)).toBeVisible();
}

async function confirmRestore(page: Page): Promise<void> {
  await restoreButton(page).click();
  await restoreDialog(page).getByRole('button', { name: 'Restore default', exact: true }).click();
  await expect(restoredToast(page)).toBeVisible();
}

/** Types at the end of the editor's text, key by key. */
async function typeAtEnd(page: Page, text: string): Promise<void> {
  await editor(page).evaluate((el: HTMLTextAreaElement) => {
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
  });
  await editor(page).pressSequentially(text);
}

/**
 * The first save answers 500, the next one goes through. `lists.fail` only covers GET routes, so the page's own fetch
 * answers the first POST before the mock sees it. Call before the first goto.
 */
async function failFirstSave(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    let failed = false;
    window.fetch = async (input, init) => {
      const req = input instanceof Request ? input : undefined;
      const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
      const path = new URL(req ? req.url : String(input), window.location.href).pathname;
      if (method === 'POST' && /\/api\/platform\/prompt-templates$/.test(path) && !failed) {
        failed = true;
        return new Response(JSON.stringify({ type: 'internal', title: 'Internal server error', status: 500 }), {
          status: 500,
          headers: { 'content-type': 'application/problem+json' },
        });
      }
      return original(input, init);
    };
  });
}

/**
 * Keeps what the mock server holds across a reload: once a DELETE of the template has succeeded, later loads start from
 * `default` (no row). Without a successful DELETE the scenario stays, so a restore that saved nothing fails the reload.
 */
async function keepRestoreAcrossReload(page: Page): Promise<void> {
  const flag = 'agentdesk.e2e.promptTemplateRestored';
  await page.evaluate((restored) => {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const req = input instanceof Request ? input : undefined;
      const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
      const url = new URL(req ? req.url : String(input), window.location.href);
      const res = await original(input, init);
      if (method === 'DELETE' && url.pathname.includes('/prompt-templates/') && res.ok) {
        sessionStorage.setItem(restored, 'yes');
      }
      return res;
    };
  }, flag);
  // Registered after the scenario seed of `open`, so it runs after it on the next load.
  await page.addInitScript(
    ([restored, key]) => {
      if (sessionStorage.getItem(restored)) sessionStorage.setItem(key, 'default');
    },
    [flag, PROMPT_TEMPLATE_SCENARIO_KEY] as const,
  );
}

test.describe('BR-2: menu entry opens the page', () => {
  test('TC-2.1: the Platform menu lists System prompt in order and opens the page with its editor', async ({
    page,
  }) => {
    await open(page, 'default', { path: '/platform/orgs' });
    const menu = await openSideMenu(page);
    await expect(menu).toHaveAccessibleName('Platform menu');

    const names = await menu.getByRole('link').allInnerTexts();
    expect(names.map((n) => n.trim())).toEqual([
      'Organizations',
      'Capacity',
      'Platform admins',
      'Login methods',
      'Plugins',
      'System prompt',
      'Audit log',
    ]);

    await menu.getByRole('link', { name: 'System prompt', exact: true }).click();

    await expect(page).toHaveURL(/\/platform\/system-prompt$/);
    await expect(page.getByRole('heading', { name: 'System prompt', level: 1 })).toBeVisible();
    const crumbs = page.getByRole('navigation', { name: 'Breadcrumb' });
    await expect(crumbs.getByRole('button', { name: /Platform/ })).toBeVisible();
    await expect(crumbs).toContainText('System prompt');
    await expect(editor(page)).toBeVisible();
    expect(await editor(page).evaluate((el) => el.tagName)).toBe('TEXTAREA');
  });

  test('TC-2.2: opening /platform/system-prompt directly shows the multiline editor', async ({ page }) => {
    await open(page);
    await expect(page.getByRole('heading', { name: 'System prompt', level: 1 })).toBeVisible();
    await expect(editor(page)).toBeVisible();
  });
});

test.describe('BR-3: default shown when nothing is saved', () => {
  test('TC-3.1: with no template the editor holds the built-in default and the tag reads Default', async ({ page }) => {
    await open(page);
    await loaded(page);
    expect(await editor(page).inputValue()).toMatch(/^Ticket: \{\{ticket_url\}\} in \{\{repository\}\}\./);
    await expect(tag(page, TICKET_CARD)).toHaveText('Default');
  });

  test('TC-3.1b: with no template the default starts with the new ticket line and names no command-line client', async ({
    page,
  }) => {
    await open(page);
    await loaded(page);
    expect((await editor(page).inputValue()).split('\n')[0]).toBe(DEFAULT_PROMPT_LINES[0]);
    await expect(editor(page)).not.toHaveValue(/command-line client/);
  });

  test('TC-3.2: with a customized template the editor holds it and the tag reads Customized', async ({ page }) => {
    await open(page, 'customized');
    await loaded(page);
    await expect(tag(page, TICKET_CARD)).toHaveText('Customized');
    await expect(tag(page, TICKET_CARD)).not.toHaveText('Default');
    await expect(editor(page)).toHaveValue(customTemplateText);
  });
});

test.describe('BR-5: missing placeholders block Save', () => {
  test('TC-5.1: deleting {{ticket_url}} and {{user_args}} disables Save and names both', async ({ page }) => {
    await open(page);
    await editor(page).fill(REPO);

    await expect(save(page)).toBeDisabled();
    await expect(page.getByRole('alert').filter({ hasText: 'Missing required placeholders' })).toHaveText(
      `Missing required placeholders: ${TICKET}, ${ARGS}`,
    );
    await expect(rowOf(page, TICKET)).toContainText('missing');
    await expect(rowOf(page, ARGS)).toContainText('missing');
    await expect(rowOf(page, REPO)).toContainText('present');
  });

  test('TC-5.2: deleting only {{repository}} names only it', async ({ page }) => {
    await open(page);
    await editor(page).fill(`${TICKET} ${ARGS}`);

    await expect(save(page)).toBeDisabled();
    await expect(page.getByRole('alert').filter({ hasText: 'Missing required placeholders' })).toHaveText(
      `Missing required placeholders: ${REPO}`,
    );
  });

  test('TC-5.3: after a reload the editor shows the earlier text, nothing was saved', async ({ page }) => {
    await open(page, 'customized');
    await loaded(page);
    const before = await editor(page).inputValue();
    await editor(page).fill(REPO);
    await expect(save(page)).toBeDisabled();

    await page.reload();

    await loaded(page);
    expect(await editor(page).inputValue()).toBe(before);
    await expect(tag(page, TICKET_CARD)).toHaveText('Customized');
  });

  test('TC-5.4: a 400 from the server naming a missing placeholder shows the field error and changes nothing', async ({
    page,
  }) => {
    await answerJson(page, [
      {
        method: 'POST',
        path: '/api/platform/prompt-templates$',
        status: 400,
        body: {
          type: 'validation',
          title: 'Validation failed',
          status: 400,
          errors: [{ pointer: '/template', detail: `Missing required placeholders: ${TICKET}` }],
        },
      },
    ]);
    await open(page);
    await loaded(page);
    const before = await editor(page).inputValue();

    await save(page).click();

    await expect(page.getByRole('alert').filter({ hasText: `Missing required placeholders: ${TICKET}` })).toBeVisible();
    await expect(tag(page, TICKET_CARD)).toHaveText('Default');
    await expect(editor(page)).toHaveValue(before);
  });

  test('TC-5.5: the three placeholders once each leave no error, Save enabled, all present', async ({ page }) => {
    await open(page);
    await editor(page).fill(ALL_THREE);

    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(save(page)).toBeEnabled();
    for (const token of [TICKET, REPO, ARGS]) await expect(rowOf(page, token)).toContainText('present');
  });

  test('TC-5.6: {{ticketurl}} instead of {{ticket_url}} disables Save and names {{ticket_url}}', async ({ page }) => {
    await open(page);
    await editor(page).fill(`{{ticketurl}} ${REPO} ${ARGS}`);

    await expect(save(page)).toBeDisabled();
    await expect(page.getByRole('alert').filter({ hasText: 'Missing required placeholders' })).toHaveText(
      `Missing required placeholders: ${TICKET}`,
    );
  });
});

test.describe('BR-6: blank or too long text', () => {
  test('TC-6.1: clearing the editor disables Save, shows an error and 0 of 8000 characters', async ({ page }) => {
    await open(page);
    await editor(page).fill('');

    await expect(save(page)).toBeDisabled();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByText(`0 of ${MAX} characters`)).toBeVisible();
  });

  test('TC-6.2: spaces and a newline only disable Save and show an error', async ({ page }) => {
    await open(page);
    await editor(page).fill('   \n  ');

    await expect(save(page)).toBeDisabled();
    await expect(page.getByRole('alert')).toBeVisible();
  });

  test('TC-6.3: 8001 characters disable Save, show an error and 8001 of 8000 characters', async ({ page }) => {
    await open(page);
    await editor(page).fill(textOf(MAX + 1));

    await expect(save(page)).toBeDisabled();
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(page.getByText(`${MAX + 1} of ${MAX} characters`)).toBeVisible();
  });

  test('TC-6.4: exactly 8000 characters show no error, Save enabled and 8000 of 8000 characters', async ({ page }) => {
    await open(page);
    await editor(page).fill(textOf(MAX));

    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(save(page)).toBeEnabled();
    await expect(page.getByText(`${MAX} of ${MAX} characters`)).toBeVisible();
  });

  test('TC-6.5: after entering 8001 characters and reloading the editor shows the earlier saved text', async ({
    page,
  }) => {
    await open(page, 'customized');
    await loaded(page);
    const before = await editor(page).inputValue();
    await editor(page).fill(textOf(MAX + 1));
    await expect(save(page)).toBeDisabled();

    await page.reload();

    await loaded(page);
    expect(await editor(page).inputValue()).toBe(before);
  });
});

test.describe('BR-7: save failure keeps the text', () => {
  test('TC-7.1: a server error shows the banner, keeps the edited text and no saved toast', async ({ page }) => {
    await open(page, 'saveServerError');
    await loaded(page);
    const edited = `${await editor(page).inputValue()}\nEDITED-MARK`;
    await editor(page).fill(edited);

    await save(page).click();

    await expect(saveFailedBanner(page)).toBeVisible();
    await expect(page.getByText('Your entries are kept. Try again.')).toBeVisible();
    await expect(editor(page)).toHaveValue(edited);
    await expect(savedToast(page)).toHaveCount(0);
  });

  test('TC-7.2: pressing Save again after the mock recovers shows the saved toast', async ({ page }) => {
    await failFirstSave(page);
    await open(page);
    await loaded(page);
    await editor(page).fill(`${await editor(page).inputValue()}\nEDITED-MARK`);
    await save(page).click();
    await expect(saveFailedBanner(page)).toBeVisible();

    await save(page).click();

    await expect(savedToast(page)).toBeVisible();
  });
});

test.describe('BR-8: loading and load error', () => {
  test('TC-8.1: while the list is pending the title shows with a busy skeleton and no editor', async ({ page }) => {
    await open(page, 'slowList');

    await expect(page.getByRole('heading', { name: 'System prompt', level: 1 })).toBeVisible();
    await expect(page.getByRole('status', { name: 'System prompt, loading' })).toHaveAttribute('aria-busy', 'true');
    await expect(editor(page)).toHaveCount(0);

    await loaded(page);
  });

  test('TC-8.2: a failing list shows the problem, the request id and Retry', async ({ page }) => {
    await open(page, 'default', { lists: { fail: [{ route: 'platformPromptTemplates.list', times: 3 }] } });

    await expect(page.getByText('Internal server error')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText(/Request ID: \S+/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
  });

  test('TC-8.3: Retry after the mock recovers loads the editor with the default and the tag Default', async ({
    page,
  }) => {
    await open(page, 'default', { lists: { fail: [{ route: 'platformPromptTemplates.list', times: 3 }] } });
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible({ timeout: 15_000 });

    await page.getByRole('button', { name: 'Retry' }).click();

    await loaded(page);
    await expect(tag(page, TICKET_CARD)).toHaveText('Default');
    await expect(editor(page)).toHaveValue(DEFAULT_PROMPT);
  });
});

test.describe('BR-9: placeholder list and Insert', () => {
  test('TC-9.1: the Placeholders section explains the three placeholders and offers Insert on each', async ({
    page,
  }) => {
    await open(page);
    await loaded(page);

    await expect(
      placeholders(page).getByText('Agent Desk fills these in for each run. All three are required.'),
    ).toBeVisible();
    const rows: [string, string, string][] = [
      [TICKET, 'URL of the issue or pull request', 'https://github.com/acme/app/issues/42'],
      [REPO, 'Repository full name', 'acme/app'],
      [ARGS, 'Text after the slash command', 'fix the flaky login test'],
    ];
    for (const [token, meaning, sample] of rows) {
      const row = rowOf(page, token);
      await expect(row).toContainText('present');
      await expect(row).toContainText(meaning);
      await expect(row).toContainText(`Sample: ${sample}`);
      await expect(row.getByRole('button', { name: `Insert ${token}` })).toBeVisible();
    }
  });

  test('TC-9.2: Insert {{repository}} adds it at the caret and focuses the editor', async ({ page }) => {
    await open(page);
    await editor(page).fill('AB');
    await editor(page).evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 1));

    await page.getByRole('button', { name: `Insert ${REPO}` }).click();

    await expect(editor(page)).toHaveValue(`A${REPO}B`);
    await expect(editor(page)).toBeFocused();
  });

  test('TC-9.3: Insert {{user_args}} turns missing into present and clears the error', async ({ page }) => {
    await open(page);
    await editor(page).fill(`${TICKET} ${REPO}`);
    await expect(rowOf(page, ARGS)).toContainText('missing');
    await expect(page.getByRole('alert')).toBeVisible();
    // The caret sits after the first placeholder, so that an append at the end would not pass.
    await editor(page).evaluate((el: HTMLTextAreaElement, at) => el.setSelectionRange(at, at), TICKET.length);

    await page.getByRole('button', { name: `Insert ${ARGS}` }).click();

    await expect(editor(page)).toHaveValue(`${TICKET}${ARGS} ${REPO}`);
    await expect(rowOf(page, ARGS)).toContainText('present');
    await expect(page.getByRole('alert')).toHaveCount(0);
  });
});

test.describe('BR-10: preview', () => {
  test('TC-10.1: Preview renders the default text with the sample values', async ({ page }) => {
    await open(page);
    await loaded(page);
    await expect(
      previewArea(page).getByText('Click Preview to see the prompt with sample values. Nothing is saved.'),
    ).toBeVisible();

    await previewButton(page).click();

    const rendered = previewArea(page).getByLabel('Rendered prompt');
    await expect(rendered).toContainText('https://github.com/acme/widgets/issues/7');
    await expect(rendered).toContainText('acme/widgets');
    await expect(rendered).toContainText('fix the flaky login test');
    await expect(rendered).not.toContainText('{{');
  });

  test('TC-10.2: the button reads Previewing… while rendering', async ({ page }) => {
    await open(page);
    await loaded(page);
    // Hold the render so the in-flight state can be seen.
    await page.evaluate(() => {
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
        if (url.pathname.endsWith('/prompt-previews')) await new Promise((resolve) => setTimeout(resolve, 1500));
        return original(input, init);
      };
    });

    await previewButton(page).click();

    await expect(page.getByRole('button', { name: 'Previewing…' })).toBeVisible();
    await expect(previewArea(page).getByLabel('Rendered prompt')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Preview', exact: true })).toBeVisible();
  });

  test('TC-10.3: the preview contains an unsaved edit and a reload shows the old text', async ({ page }) => {
    await open(page);
    await loaded(page);
    const before = await editor(page).inputValue();
    await editor(page).fill(`${before}\nAlways answer in French.`);

    await previewButton(page).click();

    await expect(previewArea(page).getByLabel('Rendered prompt')).toContainText('Always answer in French.');

    await page.reload();

    await loaded(page);
    await expect(editor(page)).toHaveValue(before);
  });

  test('TC-10.5: a failing preview says so and leaves the editor text unchanged', async ({ page }) => {
    await open(page, 'previewError');
    await loaded(page);
    const before = await editor(page).inputValue();

    await previewButton(page).click();

    await expect(previewArea(page).getByText('Could not render the preview. Your text is untouched.')).toBeVisible();
    await expect(editor(page)).toHaveValue(before);
  });
});

test.describe('BR-11: preview of invalid text', () => {
  test('TC-11.1: Preview with missing placeholders shows the editor error and no preview', async ({ page }) => {
    await open(page);
    await editor(page).fill(REPO);

    await previewButton(page).click();

    await expect(page.getByRole('alert').filter({ hasText: 'Missing required placeholders' })).toHaveText(
      `Missing required placeholders: ${TICKET}, ${ARGS}`,
    );
    await expect(rowOf(page, TICKET)).toContainText('missing');
    await expect(rowOf(page, ARGS)).toContainText('missing');
    await expect(previewArea(page).getByLabel('Rendered prompt')).toHaveCount(0);
  });

  test('TC-11.2: Preview of a blank editor shows a validation error and no preview', async ({ page }) => {
    await open(page);
    await editor(page).fill('');

    await previewButton(page).click();

    await expect(page.getByRole('alert')).toBeVisible();
    await expect(previewArea(page).getByLabel('Rendered prompt')).toHaveCount(0);
  });
});

test.describe('BR-12: restore default', () => {
  test('TC-12.1: Restore default opens a confirmation with both buttons', async ({ page }) => {
    await open(page, 'customized');
    await loaded(page);

    await restoreButton(page).click();

    const dialog = restoreDialog(page);
    await expect(dialog).toBeVisible();
    await expect(
      dialog.getByText('Your custom prompt is replaced by the built-in one. This applies to new runs.'),
    ).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Restore default', exact: true })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Cancel', exact: true })).toBeVisible();
  });

  test('TC-12.2: confirming restores the default, shows the toast and the tag Default', async ({ page }) => {
    await open(page, 'customized');
    await loaded(page);
    await keepRestoreAcrossReload(page);

    await restoreButton(page).click();
    await restoreDialog(page).getByRole('button', { name: 'Restore default', exact: true }).click();

    await expect(page.getByText('Default prompt restored', { exact: true })).toBeVisible();
    await expect(tag(page, TICKET_CARD)).toHaveText('Default');
    await expect(editor(page)).toHaveValue(DEFAULT_PROMPT);

    await page.reload();

    await loaded(page);
    await expect(tag(page, TICKET_CARD)).toHaveText('Default');
    await expect(editor(page)).toHaveValue(DEFAULT_PROMPT);
  });

  test('TC-12.3: Cancel closes the dialog, changes nothing and returns focus to Restore default', async ({ page }) => {
    await open(page, 'customized');
    await loaded(page);
    const custom = await editor(page).inputValue();

    await restoreButton(page).click();
    await restoreDialog(page).getByRole('button', { name: 'Cancel', exact: true }).click();

    await expect(restoreDialog(page)).toHaveCount(0);
    await expect(editor(page)).toHaveValue(custom);
    await expect(tag(page, TICKET_CARD)).toHaveText('Customized');
    await expect(restoreButton(page)).toBeFocused();
  });

  test('TC-12.4: with the default in force Restore default is enabled and confirming changes nothing', async ({
    page,
  }) => {
    await open(page);
    await loaded(page);
    const before = await editor(page).inputValue();
    await expect(restoreButton(page)).toBeEnabled();

    await restoreButton(page).click();
    await restoreDialog(page).getByRole('button', { name: 'Restore default', exact: true }).click();

    await expect(restoreDialog(page)).toHaveCount(0);
    await expect(editor(page)).toHaveValue(before);
    await expect(tag(page, TICKET_CARD)).toHaveText('Default');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: /restored|saved/i })).toHaveCount(0);
  });

  test('TC-12.5: a 404 on delete shows no error and the editor shows the default with the tag Default', async ({
    page,
  }) => {
    await open(page, 'deleteNotFound');
    await loaded(page);
    await expect(tag(page, TICKET_CARD)).toHaveText('Customized');

    await restoreButton(page).click();
    await restoreDialog(page).getByRole('button', { name: 'Restore default', exact: true }).click();

    await expect(restoreDialog(page)).toHaveCount(0);
    await expect(page.getByText('Could not restore. Nothing was applied.')).toHaveCount(0);
    await expect(editor(page)).toHaveValue(/^Ticket: \{\{ticket_url\}\} in \{\{repository\}\}\./);
    await expect(tag(page, TICKET_CARD)).toHaveText('Default');
  });

  test('TC-12.6: a server error on delete shows the failure in the dialog and keeps the editor', async ({ page }) => {
    await open(page, 'deleteServerError');
    await loaded(page);
    const custom = await editor(page).inputValue();

    await restoreButton(page).click();
    await restoreDialog(page).getByRole('button', { name: 'Restore default', exact: true }).click();

    const dialog = restoreDialog(page);
    await expect(dialog.getByText('Could not restore. Nothing was applied.')).toBeVisible();
    await expect(dialog.getByText('Try again.')).toBeVisible();
    await expect(editor(page)).toHaveValue(custom);
  });

  test('TC-12.7: while restoring the dialog button reads Restoring…', async ({ page }) => {
    await open(page, 'customized');
    await loaded(page);
    await page.evaluate(() => {
      const original = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const req = input instanceof Request ? input : undefined;
        const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
        const url = new URL(req ? req.url : String(input), window.location.href);
        if (method === 'DELETE' && url.pathname.includes('/prompt-templates/')) {
          await new Promise((resolve) => setTimeout(resolve, 1500));
        }
        return original(input, init);
      };
    });

    await restoreButton(page).click();
    await restoreDialog(page).getByRole('button', { name: 'Restore default', exact: true }).click();

    await expect(restoreDialog(page).getByRole('button', { name: 'Restoring…' })).toBeVisible();
  });
});

// #750: one prompt per trigger type.

const SCHEDULE_A = 'Scheduled marker A for {{repository}}.';
const SCHEDULE_B = 'Scheduled marker B for {{repository}}.';
const TICKET_MARKER = `Ticket marker: ${ALL_THREE}`;
const BOTH_SAVED = { 'ticket-execution': TICKET_MARKER, 'schedule-execution': SCHEDULE_A };
const SCHEDULE_SAVED = { 'schedule-execution': SCHEDULE_A };
/** The sample repository of a preview. */
const SAMPLE_REPO = 'acme/widgets';

/** Opens the page with nothing saved, rows kept over a reload, on the Scheduled tab. */
async function openScheduled(
  page: Page,
  scenario: PromptTemplateScenario = 'default',
  saved: Partial<Record<PromptPurpose, string>> = {},
): Promise<void> {
  await open(page, scenario, { saved });
  await openTab(page, 'Scheduled');
}

test.describe('#750 BR-1: one prompt per spawner type', () => {
  test('#750 TC-1.1: the By command and Scheduled tabs each show their own card marked Default', async ({ page }) => {
    await open(page);

    await expect(tabList(page).getByRole('tab')).toHaveCount(2);
    await expect(tab(page, 'By command')).toBeVisible();
    await expect(tab(page, 'Scheduled')).toBeVisible();

    await openTab(page, 'By command');
    await expect(tag(page, TICKET_CARD)).toHaveText('Default');

    await openTab(page, 'Scheduled');
    await expect(tag(page, SCHEDULE_CARD)).toHaveText('Default');
  });

  test('#750 TC-1.2: with only the schedule prompt saved, only Scheduled is Customized', async ({ page }) => {
    await open(page, 'default', { saved: SCHEDULE_SAVED });
    await loaded(page);
    await expect(tag(page, TICKET_CARD)).toHaveText('Default');

    await openTab(page, 'Scheduled');
    await expect(tag(page, SCHEDULE_CARD)).toHaveText('Customized');
  });

  test('#750 TC-1.3: with only the ticket prompt saved, only By command is Customized', async ({ page }) => {
    await open(page, 'default', { saved: { 'ticket-execution': TICKET_MARKER } });
    await loaded(page);
    await expect(tag(page, TICKET_CARD)).toHaveText('Customized');

    await openTab(page, 'Scheduled');
    await expect(tag(page, SCHEDULE_CARD)).toHaveText('Default');
  });

  test('#750 TC-1.4: with both saved, each tab shows its own text marked Customized', async ({ page }) => {
    await open(page, 'default', { saved: BOTH_SAVED });
    await loaded(page);
    await expectPrompt(page, 'By command', TICKET_MARKER, 'Customized');

    await openTab(page, 'Scheduled');
    await expectPrompt(page, 'Scheduled', SCHEDULE_A, 'Customized');
  });
});

test.describe('#750 BR-2: a saved schedule prompt persists', () => {
  test('#750 TC-2.1: a first save shows the message and survives a reload', async ({ page }) => {
    await openScheduled(page);
    await editor(page).fill(SCHEDULE_A);

    await saveAndWait(page);

    await reloadOn(page, 'Scheduled');
    await expectPrompt(page, 'Scheduled', SCHEDULE_A, 'Customized');
  });

  test('#750 TC-2.2: replacing a saved schedule prompt survives a reload', async ({ page }) => {
    await openScheduled(page, 'default', SCHEDULE_SAVED);
    await editor(page).fill(SCHEDULE_B);

    await saveAndWait(page);

    await reloadOn(page, 'Scheduled');
    await expectPrompt(page, 'Scheduled', SCHEDULE_B, 'Customized');
  });
});

test.describe('#750 BR-3: the prompts are independent', () => {
  test('#750 TC-3.1: saving Scheduled leaves By command as it was', async ({ page }) => {
    await openScheduled(page);
    await editor(page).fill(SCHEDULE_A);
    await saveAndWait(page);

    await openTab(page, 'By command');
    await expectPrompt(page, 'By command', DEFAULT_PROMPT, 'Default');

    await reloadOn(page, 'By command');
    await expectPrompt(page, 'By command', DEFAULT_PROMPT, 'Default');
  });

  test('#750 TC-3.2: saving By command leaves Scheduled as it was', async ({ page }) => {
    await open(page, 'default', { saved: {} });
    await loaded(page);
    await editor(page).fill(TICKET_MARKER);
    await saveAndWait(page);

    await openTab(page, 'Scheduled');

    await expectPrompt(page, 'Scheduled', DEFAULT_SCHEDULE_PROMPT, 'Default');
  });

  test('#750 TC-3.3: restoring Scheduled keeps the saved ticket prompt', async ({ page }) => {
    await openScheduled(page, 'default', BOTH_SAVED);
    await confirmRestore(page);

    await openTab(page, 'By command');

    await expectPrompt(page, 'By command', TICKET_MARKER, 'Customized');
  });

  test('#750 TC-3.4: restoring By command keeps the saved schedule prompt', async ({ page }) => {
    await open(page, 'default', { saved: BOTH_SAVED });
    await loaded(page);
    await confirmRestore(page);

    await openTab(page, 'Scheduled');

    await expectPrompt(page, 'Scheduled', SCHEDULE_A, 'Customized');
  });

  test('#750 TC-3.5: an unsaved By command draft survives a save on Scheduled', async ({ page }) => {
    await open(page, 'default', { saved: {} });
    await loaded(page);
    await typeAtEnd(page, ' draft');

    await openTab(page, 'Scheduled');
    await editor(page).fill(SCHEDULE_A);
    await saveAndWait(page);

    await openTab(page, 'By command');
    await expectPrompt(page, 'By command', `${DEFAULT_PROMPT} draft`, 'Default');
    await expect(tab(page, 'By command Unsaved')).toBeVisible();
  });
});

test.describe('#750 BR-4: built-in text', () => {
  test('#750 TC-4.1: the unsaved schedule prompt is the repository line only', async ({ page }) => {
    await open(page);

    await openTab(page, 'Scheduled');

    await expectPrompt(page, 'Scheduled', DEFAULT_SCHEDULE_PROMPT, 'Default');
    await expect(editor(page)).not.toHaveValue(/RAM|agentdesk-status/);
  });

  test('#750 TC-4.2: the unsaved ticket prompt is the built-in ticket and arguments lines', async ({ page }) => {
    await open(page);
    await loaded(page);

    await expectPrompt(page, 'By command', DEFAULT_PROMPT, 'Default');
    for (const token of [TICKET, REPO, ARGS]) expect(await editor(page).inputValue()).toContain(token);
  });
});

test.describe('#750 BR-5: schedule prompt validation', () => {
  const notAvailable = 'Not available in scheduled runs:';
  const refused: { title: string; text: string; error: string }[] = [
    { title: '#750 TC-5.1: a blank text is refused', text: '', error: 'The template must not be blank.' },
    {
      title: '#750 TC-5.2: 8001 characters are refused',
      text: REPO + 'a'.repeat(MAX + 1 - REPO.length),
      error: `The template must be at most ${MAX} characters.`,
    },
    {
      title: '#750 TC-5.5: a text without {{repository}} is refused',
      text: 'Run the schedule.',
      error: `Missing required placeholders: ${REPO}`,
    },
    {
      title: '#750 TC-5.6: {{ticket_url}} is refused',
      text: `${REPO} ${TICKET}`,
      error: `${notAvailable} ${TICKET}. Remove it.`,
    },
    {
      title: '#750 TC-5.7: {{user_args}} is refused',
      text: `${REPO} ${ARGS}`,
      error: `${notAvailable} ${ARGS}. Remove it.`,
    },
    {
      title: '#750 TC-5.8: both ticket placeholders are refused and named',
      text: `${REPO} ${TICKET} ${ARGS}`,
      error: `${notAvailable} ${TICKET}, ${ARGS}. Remove them.`,
    },
    {
      title: '#750 TC-5.9: a missing placeholder is told before a not allowed one',
      text: `${TICKET} ${ARGS}`,
      error: `Missing required placeholders: ${REPO}`,
    },
  ];

  for (const { title, text, error } of refused) {
    test(title, async ({ page }) => {
      await openScheduled(page);
      await editor(page).fill(text);

      await expect(fieldError(page)).toHaveText(error);
      await expect(save(page)).toBeDisabled();

      await previewButton(page).click();

      await expect(editor(page)).toBeFocused();
      await expect(previewArea(page).getByLabel('Rendered prompt')).toHaveCount(0);

      await reloadOn(page, 'Scheduled');
      await expectPrompt(page, 'Scheduled', DEFAULT_SCHEDULE_PROMPT, 'Default');
    });
  }

  test('#750 TC-5.3: exactly 8000 characters are saved', async ({ page }) => {
    await openScheduled(page);
    await editor(page).fill(REPO + 'a'.repeat(MAX - REPO.length));
    await expect(fieldError(page)).toHaveCount(0);

    await saveAndWait(page);

    await expect(tag(page, SCHEDULE_CARD)).toHaveText('Customized');
  });

  test('#750 TC-5.4: {{repository}} alone is saved', async ({ page }) => {
    await openScheduled(page);
    await editor(page).fill(REPO);

    await saveAndWait(page);

    await expect(tag(page, SCHEDULE_CARD)).toHaveText('Customized');
  });

  test('#750 TC-5.10: any other placeholder stays as literal text', async ({ page }) => {
    await openScheduled(page);
    await editor(page).fill(`${REPO} {{branch}}`);
    await expect(fieldError(page)).toHaveCount(0);

    await previewButton(page).click();
    await expect(previewArea(page).getByLabel('Rendered prompt')).toHaveText(`${SAMPLE_REPO} {{branch}}`);

    await saveAndWait(page);
  });
});

test.describe('#750 BR-6: ticket prompt placeholders', () => {
  const cases: { id: string; text: string; missing: string[] }[] = [
    { id: 'TC-6.1', text: `${REPO} ${ARGS}`, missing: [TICKET] },
    { id: 'TC-6.2', text: `${TICKET} ${ARGS}`, missing: [REPO] },
    { id: 'TC-6.3', text: `${TICKET} ${REPO}`, missing: [ARGS] },
    { id: 'TC-6.4', text: 'Do the work.', missing: [TICKET, REPO, ARGS] },
  ];

  for (const { id, text, missing } of cases) {
    test(`#750 ${id}: the error names ${missing.join(', ')} as missing`, async ({ page }) => {
      await open(page);
      await editor(page).fill(text);

      await expect(fieldError(page)).toHaveText(`Missing required placeholders: ${missing.join(', ')}`);
      await expect(save(page)).toBeDisabled();
    });
  }

  test('#750 TC-6.5: a ticket prompt with all three is saved', async ({ page }) => {
    await open(page);
    await editor(page).fill(TICKET_MARKER);

    await saveAndWait(page);

    await expect(tag(page, TICKET_CARD)).toHaveText('Customized');
  });
});

test.describe('#750 BR-12: placeholder list per prompt', () => {
  test('#750 TC-12.1: Scheduled lists only {{repository}}', async ({ page }) => {
    await open(page);

    await openTab(page, 'Scheduled');

    await expect(placeholders(page).getByRole('listitem')).toHaveCount(1);
    await expect(rowOf(page, REPO)).toBeVisible();
    await expect(placeholders(page)).not.toContainText(TICKET);
    await expect(placeholders(page)).not.toContainText(ARGS);
    await expect(
      placeholders(page).getByText('Agent Desk fills this in for each run. It is required.', { exact: true }),
    ).toBeVisible();
  });

  test('#750 TC-12.2: By command still lists all three', async ({ page }) => {
    await open(page);
    await openTab(page, 'Scheduled');

    await openTab(page, 'By command');

    await expect(placeholders(page).getByRole('listitem')).toHaveCount(3);
    for (const token of [TICKET, REPO, ARGS]) await expect(rowOf(page, token)).toBeVisible();
    await expect(
      placeholders(page).getByText('Agent Desk fills these in for each run. All three are required.', { exact: true }),
    ).toBeVisible();
  });
});

test.describe('#750 BR-13: restore the schedule default', () => {
  test('#750 TC-13.1: confirming restores the built-in text, after a reload too', async ({ page }) => {
    await openScheduled(page, 'default', SCHEDULE_SAVED);

    await confirmRestore(page);
    await expectPrompt(page, 'Scheduled', DEFAULT_SCHEDULE_PROMPT, 'Default');

    await reloadOn(page, 'Scheduled');
    await expectPrompt(page, 'Scheduled', DEFAULT_SCHEDULE_PROMPT, 'Default');
  });

  test('#750 TC-13.2: cancel changes nothing, after a reload too', async ({ page }) => {
    await openScheduled(page, 'default', SCHEDULE_SAVED);

    await restoreButton(page).click();
    await restoreDialog(page).getByRole('button', { name: 'Cancel', exact: true }).click();

    await expect(restoreDialog(page)).toHaveCount(0);
    await expectPrompt(page, 'Scheduled', SCHEDULE_A, 'Customized');
    await expect(restoredToast(page)).toHaveCount(0);

    await reloadOn(page, 'Scheduled');
    await expectPrompt(page, 'Scheduled', SCHEDULE_A, 'Customized');
  });
});

test.describe('#750 BR-14: preview the schedule prompt', () => {
  test('#750 TC-14.1: the built-in text is shown with a sample repository', async ({ page }) => {
    await openScheduled(page);

    await previewButton(page).click();

    await expect(previewArea(page).getByLabel('Rendered prompt')).toHaveText(filledSchedulePrompt(SAMPLE_REPO));
    await expect(savedToast(page)).toHaveCount(0);
  });

  test('#750 TC-14.2: an edited text is previewed and not saved', async ({ page }) => {
    await openScheduled(page);
    await editor(page).fill(SCHEDULE_A);

    await previewButton(page).click();
    await expect(previewArea(page).getByLabel('Rendered prompt')).toHaveText(`Scheduled marker A for ${SAMPLE_REPO}.`);

    await reloadOn(page, 'Scheduled');
    await expectPrompt(page, 'Scheduled', DEFAULT_SCHEDULE_PROMPT, 'Default');
  });
});

test.describe('#750 BR-18: a failed save keeps the text', () => {
  test('#750 TC-18.1: a server error shows the banner and keeps the schedule text', async ({ page }) => {
    await openScheduled(page, 'saveServerError');
    await editor(page).fill(SCHEDULE_A);

    await save(page).click();

    await expect(saveFailedBanner(page)).toBeVisible();
    await expect(page.getByText('Your entries are kept. Try again.')).toBeVisible();
    await expectPrompt(page, 'Scheduled', SCHEDULE_A, 'Default');
    await expect(savedToast(page)).toHaveCount(0);
  });

  test('#750 TC-18.2: a 400 for /template shows the reason under the field', async ({ page }) => {
    const reason = 'The server refused this template.';
    await answerJson(page, [
      {
        method: 'POST',
        path: '/api/platform/prompt-templates$',
        status: 400,
        body: {
          type: 'validation',
          title: 'Validation failed',
          status: 400,
          errors: [{ pointer: '/template', detail: reason }],
        },
      },
    ]);
    await openScheduled(page);
    await editor(page).fill(SCHEDULE_A);

    await save(page).click();

    await expect(card(page, SCHEDULE_CARD).getByRole('alert')).toHaveText(reason);
    await expect(editor(page)).toHaveValue(SCHEDULE_A);
  });

  test('#750 TC-18.3: saving again after one failure saves the text', async ({ page }) => {
    await failFirstSave(page);
    await openScheduled(page);
    await editor(page).fill(SCHEDULE_A);
    await save(page).click();
    await expect(saveFailedBanner(page)).toBeVisible();

    await saveAndWait(page);

    await expectPrompt(page, 'Scheduled', SCHEDULE_A, 'Customized');
  });
});

test.describe('#750 BR-19: unsaved text survives a tab switch', () => {
  test('#750 TC-19.1: the schedule draft is kept over a switch and not saved', async ({ page }) => {
    await openScheduled(page);
    await editor(page).fill(SCHEDULE_A);

    await openTab(page, 'By command');
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await openTab(page, 'Scheduled');

    await expect(editor(page)).toHaveValue(SCHEDULE_A);
    await expect(savedToast(page)).toHaveCount(0);

    await reloadOn(page, 'Scheduled');
    await expectPrompt(page, 'Scheduled', DEFAULT_SCHEDULE_PROMPT, 'Default');
  });

  test('#750 TC-19.2: the By command draft is kept over a switch', async ({ page }) => {
    await open(page);
    await loaded(page);
    await typeAtEnd(page, ' draft');

    await openTab(page, 'Scheduled');
    await openTab(page, 'By command');

    await expectPrompt(page, 'By command', `${DEFAULT_PROMPT} draft`, 'Default');
  });

  test('#750 TC-19.3: each tab holds only its own addition', async ({ page }) => {
    await open(page);
    await loaded(page);
    await typeAtEnd(page, ' one');
    await openTab(page, 'Scheduled');
    await typeAtEnd(page, ' two');

    await openTab(page, 'By command');
    await expect(editor(page)).toHaveValue(`${DEFAULT_PROMPT} one`);

    await openTab(page, 'Scheduled');
    await expect(editor(page)).toHaveValue(`${DEFAULT_SCHEDULE_PROMPT} two`);
  });
});

test.describe('#750 BR-20: unsaved mark', () => {
  test('#750 TC-20.1: with nothing edited no tab has a mark', async ({ page }) => {
    await open(page);
    await loaded(page);
    await openTab(page, 'Scheduled');
    await openTab(page, 'By command');

    await expect(tab(page, 'By command')).toBeVisible();
    await expect(tab(page, 'Scheduled')).toBeVisible();
    await expect(tabList(page)).not.toContainText('Unsaved');
  });

  test('#750 TC-20.2: an edit marks Scheduled, also after a switch', async ({ page }) => {
    await openScheduled(page);

    await typeAtEnd(page, ' x');
    await expect(tab(page, 'Scheduled Unsaved')).toBeVisible();

    await openTab(page, 'By command');
    await expect(tab(page, 'Scheduled Unsaved')).toBeVisible();
    await expect(tab(page, 'By command')).toBeVisible();
  });

  test('#750 TC-20.3: an edit marks By command while Scheduled is open', async ({ page }) => {
    await open(page);
    await loaded(page);
    await typeAtEnd(page, ' x');

    await openTab(page, 'Scheduled');

    await expect(tab(page, 'By command Unsaved')).toBeVisible();
    await expect(tab(page, 'Scheduled')).toBeVisible();
  });

  test('#750 TC-20.4: both tabs can carry a mark', async ({ page }) => {
    await open(page);
    await loaded(page);
    await typeAtEnd(page, ' x');
    await openTab(page, 'Scheduled');
    await typeAtEnd(page, ' x');

    await expect(tab(page, 'By command Unsaved')).toBeVisible();
    await expect(tab(page, 'Scheduled Unsaved')).toBeVisible();
  });

  test('#750 TC-20.5: saving removes the mark', async ({ page }) => {
    await openScheduled(page);
    await editor(page).fill(SCHEDULE_A);
    await expect(tab(page, 'Scheduled Unsaved')).toBeVisible();

    await saveAndWait(page);

    await expect(tab(page, 'Scheduled')).toBeVisible();
  });

  test('#750 TC-20.6: restoring the default removes the mark and the edit', async ({ page }) => {
    await openScheduled(page, 'default', SCHEDULE_SAVED);
    await typeAtEnd(page, ' x');
    await expect(tab(page, 'Scheduled Unsaved')).toBeVisible();

    await confirmRestore(page);

    await expect(tab(page, 'Scheduled')).toBeVisible();
    await expect(editor(page)).toHaveValue(DEFAULT_SCHEDULE_PROMPT);
  });

  test('#750 TC-20.7: typing the built-in text back removes the mark', async ({ page }) => {
    await openScheduled(page);
    await typeAtEnd(page, ' x');
    await expect(tab(page, 'Scheduled Unsaved')).toBeVisible();

    await editor(page).press('Backspace');
    await editor(page).press('Backspace');

    await expect(editor(page)).toHaveValue(DEFAULT_SCHEDULE_PROMPT);
    await expect(tab(page, 'Scheduled')).toBeVisible();
  });

  test('#750 TC-20.8: typing the saved text back removes the mark', async ({ page }) => {
    await openScheduled(page, 'default', SCHEDULE_SAVED);
    await typeAtEnd(page, ' x');
    await expect(tab(page, 'Scheduled Unsaved')).toBeVisible();

    await editor(page).press('Backspace');
    await editor(page).press('Backspace');

    await expect(editor(page)).toHaveValue(SCHEDULE_A);
    await expect(tab(page, 'Scheduled')).toBeVisible();
  });

  test('#750 TC-20.9: a failed save keeps the mark', async ({ page }) => {
    await openScheduled(page, 'saveServerError');
    await editor(page).fill(SCHEDULE_A);

    await save(page).click();
    await expect(saveFailedBanner(page)).toBeVisible();
    await expect(tab(page, 'Scheduled Unsaved')).toBeVisible();

    await openTab(page, 'By command');
    await expect(tab(page, 'Scheduled Unsaved')).toBeVisible();
  });
});
