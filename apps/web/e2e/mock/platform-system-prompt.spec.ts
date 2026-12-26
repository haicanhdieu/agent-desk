import { expect, test, type Locator, type Page } from '@playwright/test';
import type { MockLists } from '../../src/mocks/msw/e2eLists';
import { PROMPT_TEMPLATE_SCENARIO_KEY, type PromptTemplateScenario } from '../../src/mocks/msw/promptTemplateScenarios';
import { customTemplateText } from '../../src/mocks/dto/promptTemplates';
import { DEFAULT_PROMPT, DEFAULT_PROMPT_LINES } from '../ticket-prompt';
import {
  answerJson,
  openSideMenu,
  seedLists,
  seedPlatform,
  SESSION_MOCK_NOW,
  useMockPromptTemplateScenario as seedPromptTemplates,
} from './mock';

/*
 * The System prompt page (ADR-0111, mock cases: TC-2.1, TC-2.2,
 * TC-3.1, TC-3.2, TC-5.1 to TC-5.6, TC-6.1 to TC-6.5, TC-7.1, TC-7.2, TC-8.1 to TC-8.3, TC-9.1 to TC-9.3, TC-10.1 to
 * TC-10.3, TC-10.5, TC-11.1, TC-11.2, TC-12.1 to TC-12.7).
 *
 * Every test seeds the platform scenario and the prompt template scenario (mock.ts `useMockPromptTemplateScenario`)
 * before its first goto, with a clock fixed at SESSION_MOCK_NOW. `default` has no saved template; `customized` starts with
 * one row. The mock store lives in the page, so a reload starts it again from the scenario (TC-12.2 carries a restore over
 * its reload with `keepRestoreAcrossReload`).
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
  opts: { path?: string; lists?: MockLists } = {},
): Promise<void> {
  await page.clock.install({ time: new Date(SESSION_MOCK_NOW) });
  await seedPlatform(page, 'platformAdminOrgs');
  await seedPromptTemplates(page, scenario);
  if (opts.lists) await seedLists(page, opts.lists);
  await page.goto(opts.path ?? PAGE_PATH);
}

/** A valid text of exactly `length` characters. */
const textOf = (length: number): string => ALL_THREE + 'x'.repeat(length - ALL_THREE.length);

const editor = (page: Page): Locator => page.getByLabel('System prompt template');
const save = (page: Page): Locator => page.getByRole('button', { name: 'Save', exact: true });
const previewButton = (page: Page): Locator => page.getByRole('button', { name: /^Preview|Previewing/ });
const restoreButton = (page: Page): Locator => page.getByRole('button', { name: 'Restore default', exact: true });
const tag = (page: Page): Locator =>
  page.getByRole('region', { name: 'Ticket-execution prompt' }).locator('span').first();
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
    await expect(tag(page)).toHaveText('Default');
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
    await expect(tag(page)).toHaveText('Customized');
    await expect(tag(page)).not.toHaveText('Default');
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
    await expect(tag(page)).toHaveText('Customized');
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
    await expect(tag(page)).toHaveText('Default');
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
    // The first save answers 500 (one failure); the next one goes through. `lists.fail` only covers GET routes, so the
    // page's own fetch answers the first POST before the mock sees it.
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
    await expect(tag(page)).toHaveText('Default');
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
    await expect(tag(page)).toHaveText('Default');
    await expect(editor(page)).toHaveValue(DEFAULT_PROMPT);

    await page.reload();

    await loaded(page);
    await expect(tag(page)).toHaveText('Default');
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
    await expect(tag(page)).toHaveText('Customized');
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
    await expect(tag(page)).toHaveText('Default');
    await expect(page.getByRole('alert')).toHaveCount(0);
    await expect(page.getByRole('status').filter({ hasText: /restored|saved/i })).toHaveCount(0);
  });

  test('TC-12.5: a 404 on delete shows no error and the editor shows the default with the tag Default', async ({
    page,
  }) => {
    await open(page, 'deleteNotFound');
    await loaded(page);
    await expect(tag(page)).toHaveText('Customized');

    await restoreButton(page).click();
    await restoreDialog(page).getByRole('button', { name: 'Restore default', exact: true }).click();

    await expect(restoreDialog(page)).toHaveCount(0);
    await expect(page.getByText('Could not restore. Nothing was applied.')).toHaveCount(0);
    await expect(editor(page)).toHaveValue(/^Ticket: \{\{ticket_url\}\} in \{\{repository\}\}\./);
    await expect(tag(page)).toHaveText('Default');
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
