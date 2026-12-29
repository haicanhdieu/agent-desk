import { randomBytes } from 'node:crypto';
import { expect, request, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import pg from 'pg';
import {
  DEFAULT_TICKET_PROMPT_TEMPLATE,
  PROMPT_PREVIEW_VALUES,
  RuleDto,
  RunListResponse,
  RunNowResponse,
  pageOf,
  type PromptPurpose,
} from '@agentdesk/contracts';
import {
  DEFAULT_PROMPT_LINES,
  DEFAULT_SCHEDULE_PROMPT,
  filledDefaultPrompt,
  filledSchedulePrompt,
} from '../ticket-prompt';
import { buildCast, disposeCast, type Actor, type Cast } from './rbac-cast';
import {
  addFakeTicket,
  API,
  asPlatformAdmin,
  commentOn,
  endLiveRuns,
  fakeHostsUrl,
  ok,
  PLATFORM_ADMIN_HANDLE,
  platformAdminContext,
  projectFor,
  REPO,
  runOf,
  setAutoResumeMax,
} from './helpers';

/*
 * Local end-to-end for the platform System prompt (one prompt per trigger type: ticket-execution and
 * schedule-execution). Cases titled `#750 TC-…` are those of the trigger type prompts spec. The older cases cover the
 * ticket prompt:
 * BR-1 (non-platform-admins are refused), BR-4 (save persists), BR-10 (preview saves nothing and creates no run),
 * BR-14 (a run uses the saved template), BR-15 (earlier runs keep their prompt) and BR-16 (user args stay literal).
 * Each template is one global setting, so every local case that saves a prompt is in this file, which runs serially and
 * restores both defaults when it ends.
 * A run's final prompt is read from the run (`GET /api/runs/:id`, finalPrompt): no source names a screen for it.
 */

test.describe.configure({ mode: 'serial', timeout: 180_000 });

const PURPOSE: PromptPurpose = 'ticket-execution';
const SCHEDULE: PromptPurpose = 'schedule-execution';
const PURPOSES = [PURPOSE, SCHEDULE] as const;
const TEMPLATES = '/api/platform/prompt-templates';
const SECRET_MARK = 'SECRET-TEMPLATE-MARK';
const PLACEHOLDERS = '{{ticket_url}} {{repository}} {{user_args}}';
const EDITOR = 'System prompt template';
const DATABASE_URL =
  process.env['AGENTDESK_E2E_DATABASE_URL'] ?? 'postgres://postgres:postgres@localhost:54329/agentdesk';
/** The web URL the fake provider gives a ticket (plugins/fake-scm `getTicket`). */
const ticketUrlOf = (kind: 'issue' | 'pr', number: number): string =>
  kind === 'pr' ? fakeHostsUrl(`/fake/${REPO}/pulls/${number}`) : `http://fake.invalid/${REPO}/issues/${number}`;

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
  if (pa) for (const purpose of PURPOSES) await restoreDefault(pa, purpose).catch(() => null);
  if (cast) await disposeCast(cast).catch(() => null);
  await pa?.dispose().catch(() => null);
});

async function savedTemplates(
  api: APIRequestContext,
  purpose: PromptPurpose,
): Promise<{ id: string; template: string }[]> {
  const body = (await ok(await api.get(`${TEMPLATES}?purpose=${purpose}`), 200, 'templates list')) as {
    items: { id: string; template: string }[];
  };
  return body.items;
}

/** Saves the template as the platform admin: an update when one exists, else a create. */
async function saveTemplate(api: APIRequestContext, purpose: PromptPurpose, template: string): Promise<void> {
  const [existing] = await savedTemplates(api, purpose);
  if (existing) await ok(await api.put(`${TEMPLATES}/${existing.id}`, { data: { template } }), 200, 'template update');
  else await ok(await api.post(TEMPLATES, { data: { purpose, template } }), 201, 'template create');
}

async function restoreDefault(api: APIRequestContext, purpose: PromptPurpose): Promise<void> {
  for (const t of await savedTemplates(api, purpose)) {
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
): Promise<{ prompt: string; number: number; runId: string }> {
  const { handle, projectId } = await projectFor(page);
  await allowIssueFollowUp(page, projectId);
  const number = await addFakeTicket(page, kind);
  const comment = await commentOn(page, projectId, number, `/code-review${args === '' ? '' : ` ${args}`}`, handle);
  expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
  const runId = comment.runId ?? '';
  await expect
    .poll(async () => (await runOf(page, runId)).finalPrompt, { timeout: 60_000, intervals: [200, 500, 1000] })
    .not.toBeNull();
  return { prompt: (await runOf(page, runId)).finalPrompt ?? '', number, runId };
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
    await saveTemplate(pa, PURPOSE, `${SECRET_MARK}\n${PLACEHOLDERS}`);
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
    await restoreDefault(pa, PURPOSE);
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
    await restoreDefault(pa, PURPOSE);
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
    await restoreDefault(pa, PURPOSE);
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

      expect(await savedTemplates(pa, PURPOSE)).toHaveLength(0);
      await admin.reload();
      await expect(editorOf(admin)).toHaveValue(DEFAULT_TICKET_PROMPT_TEMPLATE, { timeout: 30_000 });
      expect((await editorOf(admin).inputValue()).split('\n')).toEqual([...DEFAULT_PROMPT_LINES]);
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

    await saveTemplate(pa, PURPOSE, `${marker}\n${PLACEHOLDERS}`);
    await expect(await systemPart()).toContainText(marker);
    // A scheduled spawner never reads the ticket template.
    const scheduled = await systemPart();
    await page.getByRole('radio', { name: 'On a schedule' }).check();
    await expect(scheduled).toContainText(filledSchedulePrompt(REPO));
    await expect(scheduled).not.toContainText('agentdesk-status');
    await expect(scheduled).not.toContainText(marker);

    await restoreDefault(pa, PURPOSE);
    const restored = await systemPart();
    const [ticketLine = ''] = filledDefaultPrompt({ ...PROMPT_PREVIEW_VALUES, repository: REPO });
    await expect(restored).toContainText(ticketLine);
    await expect(restored).not.toContainText('command-line client');
    await expect(restored).not.toContainText('AGENTDESK_ACCESS_HELP');
    await expect(restored).not.toContainText('agentdesk-status');
    await expect(restored).not.toContainText(marker);
  });
});

test.describe('BR-14: a run uses the saved template', () => {
  test('TC-14.1: an issue comment run uses the saved template with its real values', async ({ page }) => {
    await saveTemplate(pa, PURPOSE, `CUSTOM-MARK\n${PLACEHOLDERS}`);
    const { prompt, number } = await promptOfNewRun(page, 'issue', 'fix login');
    // The rendered template is the tail of the prompt, after the skill line.
    expect(prompt.split('\n').slice(1)).toEqual(['CUSTOM-MARK', `${ticketUrlOf('issue', number)} ${REPO} fix login`]);
    expect(prompt).not.toContain('{{');
  });

  test('TC-14.2: a pull request comment run uses the saved template with the pull request URL', async ({ page }) => {
    await saveTemplate(pa, PURPOSE, `CUSTOM-MARK\n${PLACEHOLDERS}`);
    const { prompt, number } = await promptOfNewRun(page, 'pr', 'review it');
    expect(prompt.split('\n').slice(1)).toEqual(['CUSTOM-MARK', `${ticketUrlOf('pr', number)} ${REPO} review it`]);
    expect(prompt).not.toContain('{{');
  });

  test('TC-14.3: with the default restored a run uses the default text', async ({ page }) => {
    await restoreDefault(pa, PURPOSE);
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
    await restoreDefault(pa, PURPOSE);
    const first = await newRun(page, 'first');
    const before = await promptOf(page, first);
    expect(before).not.toContain('LATER-MARK');

    await saveTemplate(pa, PURPOSE, `LATER-MARK\n${PLACEHOLDERS}`);
    expect(await promptOf(page, first)).toBe(before);

    const second = await newRun(page, 'second');
    expect(await promptOf(page, second)).toContain('LATER-MARK');
  });

  test('TC-15.2: restoring the default leaves a run created with a saved template unchanged', async ({ page }) => {
    await saveTemplate(pa, PURPOSE, `EARLY-MARK\n${PLACEHOLDERS}`);
    const runId = await newRun(page, 'early');
    await restoreDefault(pa, PURPOSE);
    expect(await promptOf(page, runId)).toContain('EARLY-MARK');
  });

  test('TC-15.3: a run resumed after a save keeps the prompt it was created with', async ({ page }) => {
    await saveTemplate(pa, PURPOSE, `BEFORE-MARK\n${PLACEHOLDERS}`);
    // autoResumeMax 0 so the crash pauses at once instead of auto-resuming, as the other specs do.
    await setAutoResumeMax(page, (await projectFor(page)).projectId, 0);
    // The fake agent exits after its first turn and the run parks as paused: it can be resumed.
    const runId = await newRun(page, 'crash ', '--fake-fail');
    const created = await promptOf(page, runId);
    expect(created).toContain('BEFORE-MARK');
    await expect.poll(async () => (await runOf(page, runId)).status, { timeout: 60_000 }).toBe('paused');

    await saveTemplate(pa, PURPOSE, `AFTER-MARK\n${PLACEHOLDERS}`);
    await ok(await page.request.post(`/api/runs/${runId}/resume`), 204, 'resume run');
    await expect.poll(async () => (await runOf(page, runId)).status, { timeout: 60_000 }).not.toBe('paused');
    expect(await promptOf(page, runId)).toBe(created);
    expect(await promptOf(page, runId)).not.toContain('AFTER-MARK');
  });
});

test.describe('BR-16: user args are shown literally', () => {
  test.beforeAll(async () => {
    await restoreDefault(pa, PURPOSE);
  });

  test('TC-16.1: braces in the args are not expanded', async ({ page }) => {
    const { prompt, number } = await promptOfNewRun(page, 'issue', 'see {{ticket_url}} and {{x}}');
    expect(prompt).toContain('Arguments from the user: see {{ticket_url}} and {{x}}');
    const argsLine = prompt.split('\n').find((line) => line.startsWith('Arguments from the user:'));
    expect(argsLine).toContain('{{ticket_url}}');
    expect(argsLine).toContain('{{x}}');
    expect(argsLine).not.toContain(`${number}`);
  });

  /** Stores three-line args on this run and drops its recorded prompt, so that its next pod start records one anew. */
  async function seedThreeLineArgs(runId: string): Promise<void> {
    const client = new pg.Client({ connectionString: DATABASE_URL });
    await client.connect();
    try {
      const result = await client.query('UPDATE runs SET args = $2, final_prompt = NULL WHERE id = $1', [
        runId,
        'line1\nline2\nline3',
      ]);
      expect(result.rowCount, 'the three-line args were stored').toBe(1);
    } finally {
      await client.end();
    }
  }

  // The args are seeded in the database: a comment delivers only its first line
  // (packages/core/src/router/parse-command.ts), so no command can give a run multi-line args. The paused run is then
  // resumed, and the worker renders its prompt from the stored args.
  test('TC-16.2: args on three lines show on one line', async ({ page }) => {
    // autoResumeMax 0 so the fake crash pauses the run at once.
    await setAutoResumeMax(page, (await projectFor(page)).projectId, 0);
    const { runId } = await promptOfNewRun(page, 'issue', 'crash --fake-fail');
    await expect.poll(async () => (await runOf(page, runId)).status, { timeout: 60_000 }).toBe('paused');

    await seedThreeLineArgs(runId);
    await ok(await page.request.post(`/api/runs/${runId}/resume`), 204, 'resume run');
    await expect
      .poll(async () => (await runOf(page, runId)).finalPrompt, { timeout: 60_000, intervals: [200, 500, 1000] })
      .not.toBeNull();
    const prompt = (await runOf(page, runId)).finalPrompt ?? '';
    expect(prompt.split('\n')).toContain('Arguments from the user: line1 line2 line3');
    // A cancel before the resumed session is up only gives up the resume, and the run stays paused.
    await expect.poll(async () => (await runOf(page, runId)).status, { timeout: 60_000 }).toBe('idle');
    await endLiveRuns(page);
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

// ---- #750: one prompt per trigger type ----

const MARK_A = 'Scheduled marker A for {{repository}}.';
const MARK_B = 'Scheduled marker B for {{repository}}.';
const filled = (template: string): string => template.replace('{{repository}}', () => REPO);
const TIDY = 'Tidy the docs.';
/** Never fires during a run of this file: Run now works on a spawner that is off. */
const WEEKLY = { type: 'schedule', cron: '0 9 * * 1', timeZone: 'Asia/Saigon' } as const;

const createdRules: string[] = [];

/** Ends the runs and deletes the spawners a case made, so the next case starts from a short list and a free project. */
async function cleanUp(page: Page): Promise<void> {
  await endLiveRuns(page);
  for (const id of createdRules.splice(0)) await page.request.delete(`/api/rules/${id}`);
}

const uniqueName = (): string => `e2e-750-${randomBytes(4).toString('hex')}`;

async function createRule(page: Page, projectId: string, data: Record<string, unknown>): Promise<RuleDto> {
  const rule = RuleDto.parse(
    await ok(await page.request.post(`/api/projects/${projectId}/rules`, { data }), 201, 'create spawner'),
  );
  createdRules.push(rule.id);
  return rule;
}

interface Spawner {
  id: string;
  name: string;
}

/** An On a schedule spawner with a custom prompt. */
async function scheduleSpawner(page: Page, projectId: string, prompt: string = TIDY): Promise<Spawner> {
  const name = uniqueName();
  const rule = await createRule(page, projectId, { name, trigger: WEEKLY, enabled: false, kind: 'prompt', prompt });
  return { id: rule.id, name };
}

async function runNow(page: Page, spawnerId: string): Promise<string> {
  return RunNowResponse.parse(await ok(await page.request.post(`/api/rules/${spawnerId}/runs`), 202, 'run now')).runId;
}

const spawnersUrl = (handle: string, projectId: string): string => `/o/${handle}/p/${projectId}/desk/spawners`;

/** Run now in the spawner row's More menu; returns the id of the run it started. */
async function pressRunNow(page: Page, handle: string, projectId: string, name: string): Promise<string> {
  const runIds = async (): Promise<string[]> =>
    RunListResponse.parse(await ok(await page.request.get(`/api/projects/${projectId}/runs?pageSize=100`), 200, 'runs'))
      .items.filter((r) => r.ruleName === name)
      .map((r) => r.id);
  const before = await runIds();
  await page.goto(spawnersUrl(handle, projectId));
  await page.getByRole('button', { name: `More actions for ${name}` }).click();
  await page
    .getByRole('dialog', { name: `Actions for ${name}` })
    .getByRole('button', { name: 'Run now' })
    .click();
  await expect(page.getByText('Run started', { exact: true })).toBeVisible();
  const started = (await runIds()).filter((id) => !before.includes(id));
  expect(started, `the new run of ${name}`).toHaveLength(1);
  return started[0] ?? '';
}

/** The prompt the run page shows, once the pod has started; loads the page anew, so a second call is a reload. */
async function shownPrompt(page: Page, handle: string, projectId: string, runId: string): Promise<string> {
  await expect
    .poll(async () => (await runOf(page, runId)).finalPrompt, { timeout: 60_000, intervals: [200, 500, 1000] })
    .not.toBeNull();
  await page.goto(`/o/${handle}/p/${projectId}/runs/${(await runOf(page, runId)).number}`);
  await page.getByRole('button', { name: 'Show Prompt', exact: true }).click();
  const region = page.getByRole('region', { name: 'Final prompt' });
  await expect(region).toBeVisible();
  return (await region.textContent()) ?? '';
}

interface SpawnerForm {
  form: Locator;
  /** The read-only lines themselves, without the part's label and help. */
  lines: Locator;
  part: Locator;
}

/** Opens the new spawner form from the page that is already loaded. */
async function openForm(page: Page, trigger: 'On a schedule' | 'By command'): Promise<SpawnerForm> {
  await page.getByRole('button', { name: 'New spawner' }).first().click();
  const form = page.getByRole('complementary', { name: 'New spawner' });
  await form.getByRole('radio', { name: trigger }).check();
  await form.getByRole('radio', { name: 'Custom prompt' }).click();
  const part = form.getByRole('group', { name: "Added by Agent Desk (can't be edited)" });
  return { form, part, lines: part.locator('p') };
}

test.describe('#750 BR-7: a scheduled run uses the schedule prompt in force', () => {
  test.beforeEach(async () => {
    await restoreDefault(pa, SCHEDULE);
  });
  test.afterEach(async ({ page }) => {
    await cleanUp(page);
  });

  test('#750 TC-7.1: Run now with the default shows the spawner prompt and the built-in schedule text', async ({
    page,
  }) => {
    const { handle, projectId } = await projectFor(page);
    const spawner = await scheduleSpawner(page, projectId);
    const runId = await pressRunNow(page, handle, projectId, spawner.name);
    expect(await shownPrompt(page, handle, projectId, runId)).toBe(`${TIDY}\n${filledSchedulePrompt(REPO)}`);
  });

  test('#750 TC-7.2: a schedule prompt saved after the spawner was made is the one Run now uses', async ({ page }) => {
    const { handle, projectId } = await projectFor(page);
    const spawner = await scheduleSpawner(page, projectId);
    await saveTemplate(pa, SCHEDULE, MARK_A);
    const runId = await pressRunNow(page, handle, projectId, spawner.name);
    expect(await shownPrompt(page, handle, projectId, runId)).toBe(`${TIDY}\n${filled(MARK_A)}`);
  });

  test('#750 TC-7.3: after a save and a restore, Run now uses the built-in schedule text again', async ({ page }) => {
    const { handle, projectId } = await projectFor(page);
    const spawner = await scheduleSpawner(page, projectId);
    await saveTemplate(pa, SCHEDULE, MARK_A);
    await restoreDefault(pa, SCHEDULE);
    const runId = await pressRunNow(page, handle, projectId, spawner.name);
    const prompt = await shownPrompt(page, handle, projectId, runId);
    expect(prompt).toBe(`${TIDY}\n${filledSchedulePrompt(REPO)}`);
    expect(prompt).not.toContain('Scheduled marker A');
  });

  test('#750 TC-7.4: a Skill spawner names its skill, then the schedule prompt', async ({ page }) => {
    const { handle, projectId } = await projectFor(page);
    const { items } = pageOf(RuleDto).parse(
      await ok(await page.request.get(`/api/projects/${projectId}/rules?pageSize=100`), 200, 'rules'),
    );
    const skillName = items.find((r) => r.skillName !== null)?.skillName;
    expect(skillName, 'a skill of a rule the setup made').toBeTruthy();
    const name = uniqueName();
    await createRule(page, projectId, {
      name,
      trigger: WEEKLY,
      enabled: false,
      kind: 'skill',
      skillName,
    });
    await saveTemplate(pa, SCHEDULE, MARK_A);
    const runId = await pressRunNow(page, handle, projectId, name);
    const lines = (await shownPrompt(page, handle, projectId, runId)).split('\n');
    expect(lines).toEqual([expect.stringContaining(skillName ?? ''), filled(MARK_A)]);
  });
});

test.describe('#750 BR-8: a run keeps the prompt it was created with', () => {
  test.beforeEach(async () => {
    await saveTemplate(pa, SCHEDULE, MARK_A);
  });
  test.afterEach(async ({ page }) => {
    await cleanUp(page);
  });

  /** A spawner with one run that showed marker A and was then ended, so Run now can start the next. */
  async function finishedRun(page: Page) {
    const { handle, projectId } = await projectFor(page);
    const spawner = await scheduleSpawner(page, projectId);
    const runId = await runNow(page, spawner.id);
    const prompt = await shownPrompt(page, handle, projectId, runId);
    expect(prompt).toBe(`${TIDY}\n${filled(MARK_A)}`);
    await endLiveRuns(page);
    return { handle, projectId, spawner, runId, prompt };
  }

  test('#750 TC-8.1: a later save changes new runs only', async ({ page }) => {
    const { handle, projectId, spawner, runId, prompt } = await finishedRun(page);
    await saveTemplate(pa, SCHEDULE, MARK_B);
    expect(await shownPrompt(page, handle, projectId, runId)).toBe(prompt);
    const next = await pressRunNow(page, handle, projectId, spawner.name);
    expect(await shownPrompt(page, handle, projectId, next)).toBe(`${TIDY}\n${filled(MARK_B)}`);
  });

  test('#750 TC-8.2: a later restore changes new runs only', async ({ page }) => {
    const { handle, projectId, spawner, runId, prompt } = await finishedRun(page);
    await restoreDefault(pa, SCHEDULE);
    expect(await shownPrompt(page, handle, projectId, runId)).toBe(prompt);
    const next = await pressRunNow(page, handle, projectId, spawner.name);
    expect(await shownPrompt(page, handle, projectId, next)).toBe(`${TIDY}\n${filledSchedulePrompt(REPO)}`);
  });

  test('#750 TC-8.3: a run resumed after a save still shows the prompt it was created with', async ({ page }) => {
    const { handle, projectId } = await projectFor(page);
    // 0 so the failed run pauses at once instead of resuming by itself.
    await setAutoResumeMax(page, projectId, 0);
    const spawner = await scheduleSpawner(page, projectId, `${TIDY} --fake-fail`);
    const runId = await runNow(page, spawner.id);
    await expect.poll(async () => (await runOf(page, runId)).status, { timeout: 60_000 }).toBe('paused');
    const created = await shownPrompt(page, handle, projectId, runId);
    expect(created).toContain(filled(MARK_A));

    await saveTemplate(pa, SCHEDULE, MARK_B);
    await page.getByRole('button', { name: 'Resume' }).click();
    // Only an idle run has a resumed session that could have rewritten the prompt, and a cancel before then
    // only gives up the resume.
    await expect.poll(async () => (await runOf(page, runId)).status, { timeout: 60_000 }).toBe('idle');
    const resumed = await shownPrompt(page, handle, projectId, runId);
    expect(resumed).toBe(created);
    expect(resumed).not.toContain('Scheduled marker B');
  });
});

test.describe('#750 BR-9: a comment run uses the ticket prompt', () => {
  test.beforeEach(async () => {
    await restoreDefault(pa, PURPOSE);
    await saveTemplate(pa, SCHEDULE, MARK_A);
  });
  test.afterEach(async ({ page }) => {
    await cleanUp(page);
  });

  /** A By command spawner with a custom prompt, its command posted on a new issue; the run's shown prompt. */
  async function commandRun(page: Page, args: string): Promise<{ lines: string[]; number: number }> {
    const { handle, projectId } = await projectFor(page);
    const command = uniqueName();
    await createRule(page, projectId, {
      trigger: { type: 'command', command, labelFilter: [], target: 'any' },
      enabled: true,
      kind: 'prompt',
      prompt: TIDY,
    });
    const number = await addFakeTicket(page, 'issue');
    const comment = await commentOn(page, projectId, number, `/${command}${args && ` ${args}`}`, handle);
    expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
    const prompt = await shownPrompt(page, handle, projectId, comment.runId ?? '');
    return { lines: prompt.split('\n'), number };
  }

  test('#750 TC-9.1: the run gets the built-in ticket lines and no schedule text', async ({ page }) => {
    const { lines, number } = await commandRun(page, '');
    expect(lines).toEqual([
      TIDY,
      ...filledDefaultPrompt({ ticketUrl: ticketUrlOf('issue', number), repository: REPO, userArgs: '' }),
    ]);
    expect(lines.join('\n')).not.toContain('Scheduled marker A');
    expect(lines.join('\n')).not.toContain('started by a schedule');
  });

  test('#750 TC-9.2: the run gets the saved ticket prompt and not the schedule prompt', async ({ page }) => {
    await saveTemplate(pa, PURPOSE, `Ticket marker: ${PLACEHOLDERS}`);
    const { lines, number } = await commandRun(page, 'fix it');
    expect(lines).toEqual([TIDY, `Ticket marker: ${ticketUrlOf('issue', number)} ${REPO} fix it`]);
    expect(lines.join('\n')).not.toContain('Scheduled marker A');
  });
});

test.describe('#750 BR-10: the spawner form shows the schedule prompt in force', () => {
  const HELP = 'Your prompt comes first. These lines always follow it on scheduled runs.';

  test.afterEach(async ({ page }) => {
    await cleanUp(page);
  });

  async function openSpawners(page: Page) {
    const project = await projectFor(page);
    await page.goto(spawnersUrl(project.handle, project.projectId));
    return project;
  }

  test('#750 TC-10.1: with the default, the form shows the built-in schedule text and its help', async ({ page }) => {
    await restoreDefault(pa, SCHEDULE);
    await openSpawners(page);
    const { part, lines } = await openForm(page, 'On a schedule');
    await expect(lines).toHaveText(filledSchedulePrompt(REPO));
    await expect(part.getByText(HELP, { exact: true })).toBeVisible();
  });

  test('#750 TC-10.2: the form shows the saved text, and a run of the saved spawner ends with it', async ({ page }) => {
    await saveTemplate(pa, SCHEDULE, MARK_A);
    const { handle, projectId } = await openSpawners(page);
    const { form, lines } = await openForm(page, 'On a schedule');
    await expect(lines).toHaveText(filled(MARK_A));
    const shown = (await lines.textContent()) ?? '';

    const name = uniqueName();
    await form.getByRole('textbox', { name: 'Name', exact: true }).fill(name);
    await form.getByRole('textbox', { name: 'Prompt', exact: true }).fill(TIDY);
    const saved = page.waitForResponse(
      (r) => r.request().method() === 'POST' && new URL(r.url()).pathname.endsWith('/rules'),
    );
    await form.getByRole('button', { name: 'Save spawner' }).click();
    createdRules.push(RuleDto.parse(await (await saved).json()).id);
    await expect(form).toHaveCount(0);

    const runId = await pressRunNow(page, handle, projectId, name);
    expect(await shownPrompt(page, handle, projectId, runId)).toBe(`${TIDY}\n${shown}`);
  });

  test('#750 TC-10.3: a reopened form shows the text saved since it was closed', async ({ page }) => {
    await saveTemplate(pa, SCHEDULE, MARK_A);
    await openSpawners(page);
    const first = await openForm(page, 'On a schedule');
    await expect(first.lines).toHaveText(filled(MARK_A));
    await first.form.getByRole('button', { name: 'Cancel' }).click();
    await expect(first.form).toHaveCount(0);

    await saveTemplate(pa, SCHEDULE, MARK_B);
    const second = await openForm(page, 'On a schedule');
    await expect(second.lines).toHaveText(filled(MARK_B));
    await expect(second.part).not.toContainText('Scheduled marker A');
  });

  test('#750 TC-10.4: switching the trigger reads the text another session saved', async ({ browser, page }) => {
    await saveTemplate(pa, SCHEDULE, MARK_A);
    await openSpawners(page);
    const { form, lines } = await openForm(page, 'On a schedule');
    await expect(lines).toHaveText(filled(MARK_A));

    const ctx = await platformAdminContext(browser);
    try {
      await saveTemplate(ctx.request, SCHEDULE, MARK_B);
    } finally {
      await ctx.close();
    }
    await form.getByRole('radio', { name: 'By command' }).check();
    await expect(lines).not.toContainText('Scheduled marker');
    await form.getByRole('radio', { name: 'On a schedule' }).check();
    await expect(lines).toHaveText(filled(MARK_B));
  });
});

test.describe('#750 BR-15: platform admins only, for both prompts', () => {
  const TICKET_SECRET = `${SECRET_MARK} ${PLACEHOLDERS}`;
  const SCHEDULE_SECRET = `${SECRET_MARK}-SCHEDULE {{repository}}`;
  const SECRETS = { 'ticket-execution': TICKET_SECRET, 'schedule-execution': SCHEDULE_SECRET } as const;

  test.beforeEach(async () => {
    for (const purpose of PURPOSES) await saveTemplate(pa, purpose, SECRETS[purpose]);
  });

  /** Both rows as the platform admin still sees them. */
  async function expectUnchanged(): Promise<void> {
    for (const purpose of PURPOSES) {
      expect((await savedTemplates(pa, purpose)).map((t) => t.template)).toEqual([SECRETS[purpose]]);
    }
  }

  /** The five requests for each prompt, with its real saved id: each answers `status` and no prompt text. */
  async function expectRefused(api: APIRequestContext, status: 401 | 403): Promise<void> {
    for (const purpose of PURPOSES) {
      const [saved] = await savedTemplates(pa, purpose);
      expect(saved, `saved ${purpose}`).toBeTruthy();
      const id = saved?.id ?? '';
      const template = purpose === SCHEDULE ? 'Refused {{repository}}' : `Refused ${PLACEHOLDERS}`;
      const calls = [
        ['GET list', await api.get(`${TEMPLATES}?purpose=${purpose}`)],
        ['POST create', await api.post(TEMPLATES, { data: { purpose, template } })],
        ['PUT', await api.put(`${TEMPLATES}/${id}`, { data: { template } })],
        ['DELETE', await api.delete(`${TEMPLATES}/${id}`)],
        ['POST preview', await api.post('/api/platform/prompt-previews', { data: { purpose, template } })],
      ] as const;
      for (const [label, res] of calls) {
        expect(res.status(), `${purpose} ${label}`).toBe(status);
        const text = await res.text();
        expect(text, `${purpose} ${label}`).not.toContain(SECRET_MARK);
        expect(text, `${purpose} ${label}`).not.toContain('{{ticket_url}}');
      }
    }
    await expectUnchanged();
  }

  const ROLES = [
    ['an org owner', () => cast.o, 'TC-15.1', 'TC-15.5'],
    ['a project admin', () => cast.a, 'TC-15.2', 'TC-15.6'],
    ['a member', () => cast.b, 'TC-15.3', 'TC-15.7'],
    ['a viewer', () => cast.v, 'TC-15.4', 'TC-15.8'],
  ] as const;

  for (const [role, who, pageCase, apiCase] of ROLES) {
    test(`#750 ${pageCase}: ${role} is refused the page for both prompts`, async () => {
      const { page } = who();
      for (const type of ['command', 'schedule']) {
        await page.goto(`/platform/system-prompt?type=${type}`);
        await expect(page.getByRole('heading', { name: "You don't have access" })).toBeVisible();
        await expect(page.getByRole('tab')).toHaveCount(0);
        await expect(page.getByLabel(EDITOR)).toHaveCount(0);
        await expect(page.locator('body')).not.toContainText(SECRET_MARK);
        await expect(page.locator('body')).not.toContainText('{{repository}}');
      }
      await expectUnchanged();
    });

    test(`#750 ${apiCase}: ${role} gets 403 on every request for both prompts`, async () => {
      await expectRefused(who().api, 403);
    });
  }

  test('#750 TC-15.9: a signed-out caller gets 401 on every request for both prompts', async () => {
    const anon = await request.newContext({ baseURL: API });
    try {
      await expectRefused(anon, 401);
    } finally {
      await anon.dispose();
    }
  });

  test('#750 TC-15.10: a platform admin sees the saved text of both prompts', async ({ browser }) => {
    const ctx = await platformAdminContext(browser);
    try {
      const page = await ctx.newPage();
      await openPage(page);
      await expect(editorOf(page)).toHaveValue(TICKET_SECRET);
      await page.getByRole('tab', { name: 'Scheduled', exact: true }).click();
      await expect(editorOf(page)).toHaveValue(SCHEDULE_SECRET);
    } finally {
      await ctx.close();
    }
  });
});

test.describe('#750 BR-16: the platform audit names the prompt', () => {
  /** Saves or restores on the page, then reads the newest audit row of that action. */
  async function auditedChange(
    page: Page,
    change: { purpose: PromptPurpose; save: string } | { purpose: PromptPurpose; restore: string },
  ): Promise<void> {
    const saving = 'save' in change;
    const text = saving ? change.save : change.restore;
    await restoreDefault(pa, change.purpose);
    if (!saving) await saveTemplate(pa, change.purpose, text);

    await openPage(page);
    if (change.purpose === SCHEDULE) {
      await page.getByRole('tab', { name: 'Scheduled', exact: true }).click();
      await expect(editorOf(page)).toHaveValue(saving ? DEFAULT_SCHEDULE_PROMPT : text);
    } else {
      await expect(editorOf(page)).toHaveValue(saving ? DEFAULT_TICKET_PROMPT_TEMPLATE : text);
    }
    if (saving) {
      await editorOf(page).fill(text);
      await save(page);
      await expect(toast(page, 'System prompt saved')).toBeVisible();
    } else {
      await page.getByRole('button', { name: 'Restore default', exact: true }).click();
      await page
        .getByRole('dialog', { name: 'Restore the default prompt?' })
        .getByRole('button', { name: 'Restore default', exact: true })
        .click();
      await expect(toast(page, 'Default prompt restored')).toBeVisible();
    }

    await page.goto(`/platform/audit?action=system_prompt.${saving ? 'updated' : 'restored'}`);
    const sentence = saving ? 'updated the system prompt' : 'restored the default system prompt';
    const runs = change.purpose === SCHEDULE ? 'scheduled runs' : 'ticket runs';
    const newest = page.locator('tbody tr').first();
    await expect(newest).toContainText(`${PLATFORM_ADMIN_HANDLE} ${sentence} for ${runs}`);
    await expect(page.locator('body')).not.toContainText(text.split('{{')[0] ?? text);
  }

  const CASES = [
    ['TC-16.1', 'saving the ticket prompt', { purpose: PURPOSE, save: `Ticket marker: ${PLACEHOLDERS}` }],
    ['TC-16.2', 'restoring the ticket prompt', { purpose: PURPOSE, restore: `Ticket marker: ${PLACEHOLDERS}` }],
    ['TC-16.3', 'saving the scheduled prompt', { purpose: SCHEDULE, save: MARK_A }],
    ['TC-16.4', 'restoring the scheduled prompt', { purpose: SCHEDULE, restore: MARK_A }],
  ] as const;

  for (const [id, what, change] of CASES) {
    test(`#750 ${id}: ${what} is audited by name, without the text`, async ({ browser }) => {
      const ctx = await platformAdminContext(browser);
      try {
        await auditedChange(await ctx.newPage(), change);
      } finally {
        await ctx.close();
      }
    });
  }
});
