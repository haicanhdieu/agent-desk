import { expect, request, test, type APIRequestContext, type Page } from '@playwright/test';
import { DEFAULT_TICKET_PROMPT_TEMPLATE, PROMPT_PREVIEW_VALUES, RuleDto, pageOf } from '@agentdesk/contracts';
import pg from 'pg';
import { z } from 'zod';
import { DEFAULT_PROMPT_LINES, LEGACY_PROMPT_LINES, filledDefaultPrompt } from '../ticket-prompt';
import { buildCast, disposeCast, type Actor, type Cast } from './rbac-cast';
import {
  addFakeTicket,
  API,
  asPlatformAdmin,
  commentOn,
  fakeHostsUrl,
  ok,
  platformAdminContext,
  projectFor,
  REPO,
  runOf,
  setAutoResumeMax,
} from './helpers';

/*
 * Local end-to-end for the platform System prompt (the one ticket-execution prompt every new run starts with):
 * BR-1 (non-platform-admins are refused), BR-4 (save persists), BR-10 (preview saves nothing and creates no run),
 * BR-14 (a run uses the saved template), BR-15 (earlier runs keep their prompt) and BR-16 (user args stay literal).
 * The template is one global setting, so the file runs serially and restores the default when it ends.
 * A run's final prompt is read from the run (`GET /api/runs/:id`, finalPrompt): no source names a screen for it.
 */

test.describe.configure({ mode: 'serial', timeout: 180_000 });

const PURPOSE = 'ticket-execution';
const TEMPLATES = '/api/platform/prompt-templates';
const SECRET_MARK = 'SECRET-TEMPLATE-MARK';
const PLACEHOLDERS = '{{ticket_url}} {{repository}} {{user_args}}';
const EDITOR = 'System prompt template';
/** The web URL the fake provider gives a ticket (plugins/fake-scm `getTicket`). */
const ticketUrlOf = (kind: 'issue' | 'pr', number: number): string =>
  kind === 'pr' ? fakeHostsUrl(`/fake/${REPO}/pulls/${number}`) : `http://fake.invalid/${REPO}/issues/${number}`;

const DATABASE_URL =
  process.env['AGENTDESK_E2E_DATABASE_URL'] ?? 'postgres://postgres:postgres@localhost:54329/agentdesk';

/** Given: a run created before intake stored the default, so it has no snapshot (and nothing recorded to reuse). */
async function clearRunPrompt(runId: string): Promise<void> {
  const id = z.uuid().parse(runId);
  const client = new pg.Client({ connectionString: DATABASE_URL });
  await client.connect();
  try {
    const result = await client.query('UPDATE runs SET prompt_template = NULL, final_prompt = NULL WHERE id = $1', [
      id,
    ]);
    expect(result.rowCount, 'the run row was updated').toBe(1);
  } finally {
    await client.end();
  }
}

let cast: Cast;
let pa: APIRequestContext;

test.beforeAll(async ({ browser, request: probe }) => {
  test.setTimeout(180_000);
  const ready = await probe.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
  pa = await asPlatformAdmin();
  cast = await buildCast(browser);
});

test.afterAll(async () => {
  if (pa) await restoreDefault(pa).catch(() => null);
  if (cast) await disposeCast(cast).catch(() => null);
  await pa?.dispose().catch(() => null);
});

async function savedTemplates(api: APIRequestContext): Promise<{ id: string; template: string }[]> {
  const body = (await ok(await api.get(`${TEMPLATES}?purpose=${PURPOSE}`), 200, 'templates list')) as {
    items: { id: string; template: string }[];
  };
  return body.items;
}

/** Saves the template as the platform admin: an update when one exists, else a create. */
async function saveTemplate(api: APIRequestContext, template: string): Promise<void> {
  const [existing] = await savedTemplates(api);
  if (existing) await ok(await api.put(`${TEMPLATES}/${existing.id}`, { data: { template } }), 200, 'template update');
  else await ok(await api.post(TEMPLATES, { data: { purpose: PURPOSE, template } }), 201, 'template create');
}

async function restoreDefault(api: APIRequestContext): Promise<void> {
  for (const t of await savedTemplates(api)) {
    const res = await api.delete(`${TEMPLATES}/${t.id}`);
    expect([200, 204, 404]).toContain(res.status());
  }
}

const editorOf = (page: Page) => page.getByLabel(EDITOR);
const toast = (page: Page, title: string) => page.getByRole('status').filter({ hasText: title });

async function openPage(page: Page): Promise<void> {
  await page.goto('/platform/system-prompt');
  await expect(editorOf(page), `System prompt editor at ${page.url()}`).toBeVisible({ timeout: 30_000 });
}

async function save(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Save', exact: true }).click();
}

/** A run from a comment on a new ticket; returns its recorded final prompt. */
/**
 * The setup wizard's /code-review follow-up rule targets pull requests only, so a comment on an issue starts no run.
 * A project allows one rule per command, so the rule is widened to `any` (issues and pull requests) instead of a second
 * rule being added. Idempotent: a rule that already targets `any` is left alone.
 */
async function allowIssueFollowUp(page: Page, projectId: string): Promise<void> {
  const { items } = pageOf(RuleDto).parse(
    await ok(await page.request.get(`/api/projects/${projectId}/rules?pageSize=100`), 200, 'rules'),
  );
  const rule = items.find((r) => r.trigger.type === 'command' && r.trigger.command === 'code-review');
  expect(rule, 'the /code-review follow-up rule from the setup').toBeTruthy();
  if (rule === undefined || rule.trigger.type !== 'command' || rule.trigger.target === 'any') return;
  await ok(
    await page.request.patch(`/api/rules/${rule.id}`, { data: { trigger: { ...rule.trigger, target: 'any' } } }),
    200,
    'widen rule target',
  );
}

async function promptOfNewRun(
  page: Page,
  kind: 'issue' | 'pr',
  args: string,
): Promise<{ prompt: string; number: number }> {
  const { handle, projectId } = await projectFor(page);
  await allowIssueFollowUp(page, projectId);
  const number = await addFakeTicket(page, kind);
  const comment = await commentOn(page, projectId, number, `/code-review${args === '' ? '' : ` ${args}`}`, handle);
  expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
  const runId = comment.runId ?? '';
  await expect
    .poll(async () => (await runOf(page, runId)).finalPrompt, { timeout: 60_000, intervals: [200, 500, 1000] })
    .not.toBeNull();
  return { prompt: (await runOf(page, runId)).finalPrompt ?? '', number };
}

async function forbiddenFor(who: Actor): Promise<void> {
  await who.page.goto('/platform/system-prompt');
  await expect(who.page.getByRole('heading', { name: "You don't have access" })).toBeVisible();
  await expect(who.page.getByText('This area is for platform admins.')).toBeVisible();
  await expect(who.page.getByLabel(EDITOR)).toHaveCount(0);
  await expect(who.page.locator('body')).not.toContainText(SECRET_MARK);
  await expect(who.page.locator('body')).not.toContainText('{{ticket_url}}');
}

test.describe('BR-1: tenant roles are refused', () => {
  test.beforeAll(async () => {
    await saveTemplate(pa, `${SECRET_MARK}\n${PLACEHOLDERS}`);
  });

  test('TC-1.1: an org admin sees the forbidden page and no template text', async () => {
    await forbiddenFor(cast.d);
  });

  test('TC-1.2: an org member sees the forbidden page and no template text', async () => {
    await forbiddenFor(cast.b);
  });

  test('TC-1.3: an org viewer sees the forbidden page and no template text', async () => {
    await forbiddenFor(cast.v);
  });

  test('TC-1.4: a project admin with no platform permission sees the forbidden page and no template text', async () => {
    await forbiddenFor(cast.a);
  });

  test('TC-1.5: an org admin gets 403 on every template and preview route, with no template text', async () => {
    const id = '2b1c6f0e-5d7a-4c3e-9a41-0c8f6d2e7b13';
    const body = { template: `x ${PLACEHOLDERS}` };
    const calls: [string, () => ReturnType<APIRequestContext['get']>][] = [
      ['GET list', () => cast.d.api.get(`${TEMPLATES}?purpose=${PURPOSE}`)],
      ['POST create', () => cast.d.api.post(TEMPLATES, { data: { purpose: PURPOSE, ...body } })],
      ['PUT random id', () => cast.d.api.put(`${TEMPLATES}/${id}`, { data: body })],
      ['DELETE random id', () => cast.d.api.delete(`${TEMPLATES}/${id}`)],
      ['POST preview', () => cast.d.api.post('/api/platform/prompt-previews', { data: { purpose: PURPOSE, ...body } })],
    ];
    for (const [label, call] of calls) {
      const res = await call();
      expect(res.status(), label).toBe(403);
      const text = await res.text();
      expect(text, label).not.toContain(SECRET_MARK);
      expect(text, label).not.toContain('{{ticket_url}}');
    }
  });

  test('TC-1.6: a signed-out caller gets 401', async () => {
    const anon = await request.newContext({ baseURL: API });
    try {
      expect((await anon.get(`${TEMPLATES}?purpose=${PURPOSE}`)).status()).toBe(401);
    } finally {
      await anon.dispose();
    }
  });

  test('TC-1.7: a platform admin opens the page with the editor', async ({ browser }) => {
    const ctx = await platformAdminContext(browser);
    try {
      const page = await ctx.newPage();
      await openPage(page);
      await expect(editorOf(page)).toHaveValue(`${SECRET_MARK}\n${PLACEHOLDERS}`);
    } finally {
      await ctx.close();
    }
  });
});

test.describe('BR-4: save persists', () => {
  test.beforeAll(async () => {
    await restoreDefault(pa);
  });

  test('TC-4.1 and TC-4.2: saving shows the toast and the tag; after a reload the text is still there', async ({
    browser,
  }) => {
    const ctx = await platformAdminContext(browser);
    try {
      const page = await ctx.newPage();
      await openPage(page);
      await expect(page.getByText('Default', { exact: true })).toBeVisible();
      await editorOf(page).fill(`${DEFAULT_TICKET_PROMPT_TEMPLATE}\nAlways answer in French.`);
      await save(page);
      await expect(toast(page, 'System prompt saved')).toBeVisible();
      await expect(page.getByText('Customized', { exact: true })).toBeVisible();

      await page.reload();
      await expect(editorOf(page)).toHaveValue(`${DEFAULT_TICKET_PROMPT_TEMPLATE}\nAlways answer in French.`, {
        timeout: 30_000,
      });
      await expect(page.getByText('Customized', { exact: true })).toBeVisible();
      await expect(page.getByText('Default', { exact: true })).toHaveCount(0);
    } finally {
      await ctx.close();
    }
  });

  test('TC-4.3: a second save is an update with no error', async ({ browser }) => {
    const ctx = await platformAdminContext(browser);
    try {
      const page = await ctx.newPage();
      await openPage(page);
      const newer = `Newer text.\n${PLACEHOLDERS}`;
      await editorOf(page).fill(newer);
      await save(page);
      await expect(toast(page, 'System prompt saved')).toBeVisible();
      await expect(page.getByText('Could not save. Nothing was applied.')).toHaveCount(0);
      await page.reload();
      await expect(editorOf(page)).toHaveValue(newer, { timeout: 30_000 });
    } finally {
      await ctx.close();
    }
  });

  test('TC-4.4: a valid text of exactly 8000 characters saves and shows after a reload', async ({ browser }) => {
    const ctx = await platformAdminContext(browser);
    try {
      const page = await ctx.newPage();
      await openPage(page);
      const head = `${PLACEHOLDERS} `;
      const text = head + 'a'.repeat(8000 - head.length);
      expect(text).toHaveLength(8000);
      await editorOf(page).fill(text);
      await save(page);
      await expect(toast(page, 'System prompt saved')).toBeVisible();
      await page.reload();
      await expect(editorOf(page)).toHaveValue(text, { timeout: 30_000 });
    } finally {
      await ctx.close();
    }
  });

  test('TC-4.5: a second session saving over a stale default is refused, then saves on retry', async ({ browser }) => {
    await restoreDefault(pa);
    const ctx = await platformAdminContext(browser);
    try {
      const a = await ctx.newPage();
      const b = await ctx.newPage();
      await openPage(a);
      await openPage(b);
      const textA = `Session A.\n${PLACEHOLDERS}`;
      const textB = `Session B.\n${PLACEHOLDERS}`;
      await editorOf(a).fill(textA);
      await save(a);
      await expect(toast(a, 'System prompt saved')).toBeVisible();

      await editorOf(b).fill(textB);
      await save(b);
      await expect(b.getByText('Could not save. Nothing was applied.')).toBeVisible();
      await expect(editorOf(b)).toHaveValue(textB);

      await save(b);
      await expect(toast(b, 'System prompt saved')).toBeVisible();
      await b.reload();
      await expect(editorOf(b)).toHaveValue(textB, { timeout: 30_000 });
    } finally {
      await ctx.close();
    }
  });
});

test.describe('BR-10: preview saves nothing', () => {
  test('TC-10.4: Preview leaves the saved text and the run list unchanged', async ({ browser, page }) => {
    await restoreDefault(pa);
    const { projectId } = await projectFor(page);
    const runIds = async (): Promise<string[]> => {
      const list = (await ok(await page.request.get(`/api/projects/${projectId}/runs?pageSize=100`), 200, 'runs')) as {
        items: { id: string }[];
      };
      return list.items.map((r) => r.id).sort();
    };
    const before = await runIds();

    const ctx = await platformAdminContext(browser);
    try {
      const admin = await ctx.newPage();
      await openPage(admin);
      await editorOf(admin).fill(`Preview only.\n${PLACEHOLDERS}`);
      await admin.getByRole('button', { name: 'Preview', exact: true }).click();
      await expect(admin.getByText('Preview only.').last()).toBeVisible();
      await expect(admin.getByText('https://', { exact: false }).first()).toBeVisible();

      expect(await savedTemplates(pa)).toHaveLength(0);
      await admin.reload();
      await expect(editorOf(admin)).toHaveValue(DEFAULT_TICKET_PROMPT_TEMPLATE, { timeout: 30_000 });
      expect((await editorOf(admin).inputValue()).split('\n').slice(0, 2)).toEqual(DEFAULT_PROMPT_LINES.slice(0, 2));
      await expect(editorOf(admin)).not.toHaveValue(/command-line client|AGENTDESK_ACCESS_HELP/);
      await expect(admin.getByText('Default', { exact: true })).toBeVisible();
    } finally {
      await ctx.close();
    }
    expect(await runIds()).toEqual(before);
  });
});

test.describe('The org rules form shows the active template', () => {
  test('a saved template shows in the system part of the custom prompt form; restoring the default removes it', async ({
    page,
  }) => {
    const marker = 'ORG-FORM-TEMPLATE-MARK';
    const { handle, projectId } = await projectFor(page);
    const systemPart = async () => {
      await page.goto(`/o/${handle}/p/${projectId}/desk/spawners`);
      await page.getByRole('button', { name: 'New spawner' }).first().click();
      const form = page.getByRole('complementary', { name: 'New spawner' });
      await form.getByRole('radio', { name: 'Custom prompt' }).click();
      const added = form.getByRole('group', { name: "Added by Agent Desk (can't be edited)" });
      await expect(added).toBeVisible();
      return added;
    };

    await saveTemplate(pa, `${marker}\n${PLACEHOLDERS}`);
    await expect(await systemPart()).toContainText(marker);

    await restoreDefault(pa);
    const restored = await systemPart();
    const [ticketLine = ''] = filledDefaultPrompt({ ...PROMPT_PREVIEW_VALUES, repository: REPO });
    await expect(restored).toContainText(ticketLine);
    await expect(restored).not.toContainText('command-line client');
    await expect(restored).not.toContainText('AGENTDESK_ACCESS_HELP');
    await expect(restored).toContainText('agentdesk-status');
    await expect(restored).not.toContainText(marker);
  });
});

test.describe('BR-14: a run uses the saved template', () => {
  test('TC-14.1: an issue comment run uses the saved template with its real values', async ({ page }) => {
    await saveTemplate(pa, `CUSTOM-MARK\n${PLACEHOLDERS}`);
    const { prompt, number } = await promptOfNewRun(page, 'issue', 'fix login');
    // The rendered template is the tail of the prompt, after the skill line.
    expect(prompt.split('\n').slice(1)).toEqual(['CUSTOM-MARK', `${ticketUrlOf('issue', number)} ${REPO} fix login`]);
    expect(prompt).not.toContain('{{');
  });

  test('TC-14.2: a pull request comment run uses the saved template with the pull request URL', async ({ page }) => {
    await saveTemplate(pa, `CUSTOM-MARK\n${PLACEHOLDERS}`);
    const { prompt, number } = await promptOfNewRun(page, 'pr', 'review it');
    expect(prompt.split('\n').slice(1)).toEqual(['CUSTOM-MARK', `${ticketUrlOf('pr', number)} ${REPO} review it`]);
    expect(prompt).not.toContain('{{');
  });

  test('TC-14.3: with the default restored a run uses the default text', async ({ page }) => {
    await restoreDefault(pa);
    const { prompt, number } = await promptOfNewRun(page, 'issue', 'fix login');
    expect(prompt).not.toContain('CUSTOM-MARK');
    // The skill line, then the whole new default with this run's values.
    expect(prompt.split('\n').slice(1)).toEqual(
      filledDefaultPrompt({ ticketUrl: ticketUrlOf('issue', number), repository: REPO, userArgs: 'fix login' }),
    );
    expect(prompt).not.toContain('AGENTDESK_ACCESS_HELP');
    expect(prompt).not.toContain('{{');
  });
});

test.describe('BR-15: earlier runs keep their prompt', () => {
  async function newRun(page: Page, args: string, tail = ''): Promise<string> {
    const { handle, projectId } = await projectFor(page);
    await allowIssueFollowUp(page, projectId);
    const number = await addFakeTicket(page, 'issue');
    const comment = await commentOn(page, projectId, number, `/code-review ${args}${tail}`, handle);
    expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
    const runId = comment.runId ?? '';
    await expect
      .poll(async () => (await runOf(page, runId)).finalPrompt, { timeout: 60_000, intervals: [200, 500, 1000] })
      .not.toBeNull();
    return runId;
  }
  const promptOf = async (page: Page, runId: string): Promise<string> => (await runOf(page, runId)).finalPrompt ?? '';

  test('TC-15.1 and TC-15.4: a later save changes new runs only', async ({ page }) => {
    await restoreDefault(pa);
    const first = await newRun(page, 'first');
    const before = await promptOf(page, first);
    expect(before).not.toContain('LATER-MARK');

    await saveTemplate(pa, `LATER-MARK\n${PLACEHOLDERS}`);
    expect(await promptOf(page, first)).toBe(before);

    const second = await newRun(page, 'second');
    expect(await promptOf(page, second)).toContain('LATER-MARK');
  });

  test('TC-15.2: restoring the default leaves a run created with a saved template unchanged', async ({ page }) => {
    await saveTemplate(pa, `EARLY-MARK\n${PLACEHOLDERS}`);
    const runId = await newRun(page, 'early');
    await restoreDefault(pa);
    expect(await promptOf(page, runId)).toContain('EARLY-MARK');
  });

  test('TC-15.3: a run resumed after a save keeps the prompt it was created with', async ({ page }) => {
    await saveTemplate(pa, `BEFORE-MARK\n${PLACEHOLDERS}`);
    // autoResumeMax 0 so the crash pauses at once instead of auto-resuming, as the other specs do.
    await setAutoResumeMax(page, (await projectFor(page)).projectId, 0);
    // The fake agent exits after its first turn and the run parks as paused: it can be resumed.
    const runId = await newRun(page, 'crash ', '--fake-fail');
    const created = await promptOf(page, runId);
    expect(created).toContain('BEFORE-MARK');
    await expect.poll(async () => (await runOf(page, runId)).status, { timeout: 60_000 }).toBe('paused');

    await saveTemplate(pa, `AFTER-MARK\n${PLACEHOLDERS}`);
    await ok(await page.request.post(`/api/runs/${runId}/resume`), 204, 'resume run');
    await expect.poll(async () => (await runOf(page, runId)).status, { timeout: 60_000 }).not.toBe('paused');
    expect(await promptOf(page, runId)).toBe(created);
    expect(await promptOf(page, runId)).not.toContain('AFTER-MARK');
  });

  test('TC-15.5: a run created before the default changed keeps the old text when resumed', async ({ page }) => {
    await restoreDefault(pa);
    await setAutoResumeMax(page, (await projectFor(page)).projectId, 0);
    const runId = await newRun(page, 'crash ', '--fake-fail');
    await expect.poll(async () => (await runOf(page, runId)).status, { timeout: 60_000 }).toBe('paused');
    const ticketUrl = /http:\/\/fake\.invalid\/\S+\/issues\/\d+/.exec(await promptOf(page, runId))?.[0] ?? '';
    expect(ticketUrl, 'the ticket URL of the run').not.toBe('');
    await clearRunPrompt(runId);

    await ok(await page.request.post(`/api/runs/${runId}/resume`), 204, 'resume run');
    await expect
      .poll(async () => (await runOf(page, runId)).finalPrompt, { timeout: 60_000, intervals: [200, 500, 1000] })
      .not.toBeNull();
    // The skill line, then the whole earlier default with this run's values.
    expect((await promptOf(page, runId)).split('\n').slice(1)).toEqual(
      filledDefaultPrompt({ ticketUrl, repository: REPO, userArgs: 'crash --fake-fail' }, LEGACY_PROMPT_LINES),
    );
  });
});

test.describe('BR-16: user args are shown literally', () => {
  test.beforeAll(async () => {
    await restoreDefault(pa);
  });

  test('TC-16.1: braces in the args are not expanded', async ({ page }) => {
    const { prompt, number } = await promptOfNewRun(page, 'issue', 'see {{ticket_url}} and {{x}}');
    expect(prompt).toContain('Arguments from the user: see {{ticket_url}} and {{x}}');
    const argsLine = prompt.split('\n').find((line) => line.startsWith('Arguments from the user:'));
    expect(argsLine).toContain('{{ticket_url}}');
    expect(argsLine).toContain('{{x}}');
    expect(argsLine).not.toContain(`${number}`);
  });

  // This e2e cannot prove multi-line args: a comment delivers only its first line
  // (packages/core/src/router/parse-command.ts), so newlines never reach the renderer.
  // The behaviour is proven in apps/worker/test/run.activities.int.test.ts
  // ("arguments with braces, $& and newlines render literally on one line").
  // Spec table row TC-16.2 is therefore not met in e2e.
  test('TC-16.2: args on three lines show on one line', () => {
    test.skip(
      true,
      'Proven by the worker test "arguments with braces, $& and newlines render literally on one line", not e2e',
    );
  });

  test('TC-16.3: replacement patterns and backticks show as typed', async ({ page }) => {
    const { prompt } = await promptOfNewRun(page, 'issue', 'cost $& $1 `word`');
    expect(prompt).toContain('Arguments from the user: cost $& $1 `word`');
  });

  test('TC-16.4: empty args still create the run, with an empty value', async ({ page }) => {
    const { prompt } = await promptOfNewRun(page, 'issue', '');
    expect(prompt).toMatch(/^Arguments from the user:\s*$/m);
  });
});
