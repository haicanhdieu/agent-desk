import { expect, test, type Locator, type Page } from '@playwright/test';
import {
  API,
  commentOnNewTicket,
  podLogLines,
  runHeader,
  runOf,
  signInAndCreateProject,
  waitForStatus,
} from './helpers';

/*
 * Live run activity on the real localhost stack (the fake pod), cases from the spec's `## E2E requirements`:
 * BR-5, BR-6, BR-9, BR-10, BR-24, BR-25 and BR-28 (TC-28.1). Each case uses a fresh org and project and cancels its
 * runs in `afterEach`.
 *
 * The stack must start the worker and the api with FAKE_AGENT_RUNNER_DIR pointing at `plugins/claude-agent/runner`
 * (the fake pod loads the agent's session-log builders from it); `devbox run dev` reads it from `.env`.
 *
 * A fake turn lasts about 2 s (FAKE_TURN_MS), so a state that exists only mid-turn (two of three subagents ended, a
 * running task) is recorded by a MutationObserver on the open page (`watchAll`) instead of being polled for.
 *
 * Not written: TC-6.2. It needs a run whose provider supports tasks and whose Tasks group stays empty, and no fake-pod
 * flag starts without a task (every `--fake-activity*` variant opens "Fake task"). Activity is one list, so there is no per-group "None yet" text; the empty state
 * ("No activity reported yet") is covered by TC-5.3.
 */
test.describe.configure({ timeout: 240_000 });

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

interface Started {
  handle: string;
  projectId: string;
  runId: string;
  number: number;
}

const startedRuns: string[] = [];

test.afterEach(async ({ page }) => {
  for (const runId of startedRuns.splice(0)) {
    await page.request.post(`/api/runs/${runId}/cancel`).catch(() => null);
  }
});

/** A new org and project and a run on a new fake ticket; `flags` are fake-pod prompt flags. */
async function startRun(page: Page, flags: string): Promise<Started> {
  const { handle, projectId } = await signInAndCreateProject(page);
  const runId = await commentOnNewTicket(page, handle, projectId, `/code-review ${flags}`);
  startedRuns.push(runId);
  const run = await runOf(page, runId);
  return { handle, projectId, runId, number: run.number };
}

const runUrl = (s: Started) => `/o/${s.handle}/p/${s.projectId}/runs/${s.number}`;
const listUrl = (s: Started) => `/o/${s.handle}/p/${s.projectId}/runs`;

async function openRun(page: Page, s: Started): Promise<void> {
  await page.goto(runUrl(s));
  await expect(runHeader(page)).toBeVisible();
}

const activitySection = (page: Page): Locator =>
  page.locator('section').filter({ has: page.getByText('Activity', { exact: true }) });
const chip = (page: Page): Locator => page.getByRole('group', { name: /^(Working on|Still on): / });
const listRow = (page: Page, s: Started): Locator =>
  page.getByRole('row').filter({ has: page.getByRole('link', { name: `Run ${s.number}`, exact: true }) });

/**
 * Waits until the pod's log shows the main agent stopped while a helper still works: in the background scenario the
 * turn-end state line is `waiting background`, not `needs_input`.
 */
async function waitForMainAgentStop(runId: string): Promise<void> {
  await expect
    .poll(async () => (await podLogLines(runId)).some((l) => l.startsWith('agentdesk: state waiting background')), {
      timeout: 60_000,
      intervals: [200, 500, 1000],
    })
    .toBe(true);
}

/**
 * Records whether the page text ever matched every pattern at the same moment (a state that lasts a moment cannot be
 * polled for). Call it after the page is open, before the pod's first turn.
 */
async function watchAll(page: Page, patterns: string[]): Promise<() => Promise<boolean>> {
  const key = `__e2e_seen_${Math.random().toString(36).slice(2)}`;
  await page.evaluate(
    ({ ps, k }) => {
      Reflect.set(window, k, false);
      const res = ps.map((p) => new RegExp(p));
      const check = () => {
        const text = document.body.innerText;
        if (res.every((re) => re.test(text))) Reflect.set(window, k, true);
      };
      new MutationObserver(check).observe(document.body, { subtree: true, childList: true, characterData: true });
      check();
    },
    { ps: patterns, k: key },
  );
  return () => page.evaluate((k) => Reflect.get(window, k) === true, key);
}

const TIME = '\\d{2}:\\d{2}';

test.describe('BR-5: subagent counts', () => {
  test('TC-5.1: three subagents, two ended, one still running shows "3 subagents, 1 active"', async ({ page }) => {
    const s = await startRun(page, '--fake-activity');
    await openRun(page, s);
    const seen = await watchAll(page, ['3 subagents, 1 active']);
    await expect.poll(seen, { timeout: 60_000, intervals: [200, 500] }).toBe(true);
  });

  test('TC-5.2: after the last subagent ends the group shows "3 subagents, 0 active"', async ({ page }) => {
    const s = await startRun(page, '--fake-activity');
    await openRun(page, s);
    await waitForStatus(page, s.runId, 'idle');
    await expect(activitySection(page).getByText('3 subagents, 0 active')).toBeVisible();
  });

  test('TC-5.3: a provider that supports subagents but ran none shows no "None yet" row and no count line', async ({
    page,
  }) => {
    const s = await startRun(page, '--fake-activity-no-subagents');
    await openRun(page, s);
    await waitForStatus(page, s.runId, 'idle');
    const activity = activitySection(page);
    await expect(activity).not.toContainText('None yet');
    await expect(activity).not.toContainText('Not reported by this provider');
    await expect(activity.getByText(/\d+ subagents?, \d+ active/)).toHaveCount(0);
  });
});

test.describe('BR-6: items with text, status and times', () => {
  test('TC-6.1: a running task, a completed subagent and a running background job show status words and times', async ({
    page,
  }) => {
    const s = await startRun(page, '--fake-activity');
    await openRun(page, s);
    const seen = await watchAll(page, [
      `Fake task[\\s\\S]{0,8}Running · since ${TIME}`,
      `Fake subagent 1[\\s\\S]{0,8}Completed · ${TIME} to ${TIME}`,
      `Fake background job[\\s\\S]{0,8}Running · since ${TIME}`,
    ]);
    await expect.poll(seen, { timeout: 60_000, intervals: [200, 500] }).toBe(true);
  });
});

test.describe('BR-9: items close', () => {
  test('TC-9.1: when the turn ends no item reads Running and each shows a time range', async ({ page }) => {
    const s = await startRun(page, '--fake-activity');
    await openRun(page, s);
    await waitForStatus(page, s.runId, 'idle');
    const rows = activitySection(page).getByRole('listitem');
    await expect(rows).toHaveCount(5);
    for (const row of await rows.all()) {
      await expect(row).not.toContainText('Running');
      await expect(row).toContainText(new RegExp(`(Completed|Failed|Cancelled) · ${TIME} to ${TIME}`));
    }
  });

  test('TC-9.2: when the main agent stops while a helper works, the helper row still reads Running and the run is Running', async ({
    page,
  }) => {
    const s = await startRun(page, '--fake-activity-background');
    await openRun(page, s);
    await waitForMainAgentStop(s.runId);
    await expect(activitySection(page).getByRole('listitem').filter({ hasText: 'ABC' })).toContainText('Running');
    expect((await runOf(page, s.runId)).status).toBe('running');
  });

  test('TC-9.3: pausing the run closes the running subagent and removes the header chip', async ({ page }) => {
    const s = await startRun(page, '--fake-activity-background');
    await openRun(page, s);
    // The helper keeps the run Running (BR-24), so the run never goes idle: wait for the main agent to stop instead.
    await waitForMainAgentStop(s.runId);
    const terminal = page.getByRole('group', { name: 'Claude Code terminal' });
    await expect(terminal).toContainText('Fake Claude Code', { timeout: 15_000 });
    // Each typed line queues one more 2 s turn, so the run shows Running while the helper stays open.
    for (const line of ['step 1', 'step 2', 'step 3', 'step 4']) {
      await terminal.click();
      await page.keyboard.type(line);
      await page.keyboard.press('Enter');
    }
    await expect(runHeader(page).getByText('Running', { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(activitySection(page).getByRole('listitem').filter({ hasText: 'ABC' })).toContainText('Running');

    await runHeader(page).getByRole('button', { name: 'Stop session' }).click();
    await page.getByRole('dialog', { name: 'Stop the session?' }).getByRole('button', { name: 'Stop session' }).click();
    await waitForStatus(page, s.runId, 'paused', 90_000);
    await expect(runHeader(page).getByText('Paused', { exact: true })).toBeVisible();
    await expect(activitySection(page).getByRole('listitem').filter({ hasText: 'ABC' })).not.toContainText('Running');
    await expect(chip(page)).toHaveCount(0);
  });
});

test.describe('BR-10: reload and finished run', () => {
  test('TC-10.1: a reload shows the same task and subagent rows with the same text and statuses', async ({ page }) => {
    // The rows are noted while the run is still working: the helper "ABC" keeps the run Running after the main agent
    // stops, so the rows hold still (the plain scenario's rows change until the turn ends). The fake pod has no flag
    // for two task rows; this run shows one task row and one subagent row.
    const s = await startRun(page, '--fake-activity-background');
    await openRun(page, s);
    await waitForMainAgentStop(s.runId);
    const rows = activitySection(page).getByRole('listitem');
    await expect(rows).toHaveCount(2);
    await expect(rows.filter({ hasText: 'ABC' })).toContainText('Running');
    await expect(rows.filter({ hasText: 'Fake task' })).toContainText('Completed');
    expect((await runOf(page, s.runId)).status).toBe('running');
    const rowTexts = async () => (await rows.allInnerTexts()).map((t) => t.trim());
    const before = await rowTexts();
    await page.reload();
    await expect(runHeader(page)).toBeVisible();
    await expect.poll(rowTexts).toEqual(before);
  });

  test('TC-10.2: a finished run opened from the run list shows its items, closed, with no loading error', async ({
    page,
  }) => {
    const s = await startRun(page, '--fake-activity');
    await waitForStatus(page, s.runId, 'idle');
    await openRun(page, s);
    await runHeader(page).getByRole('button', { name: 'Finish run' }).click();
    await waitForStatus(page, s.runId, 'succeeded', 90_000);

    await page.goto(listUrl(s));
    await listRow(page, s)
      .getByRole('link', { name: `Run ${s.number}`, exact: true })
      .click();
    await expect(runHeader(page)).toBeVisible();
    const activity = activitySection(page);
    const rows = activity.getByRole('listitem');
    await expect(rows).toHaveCount(5);
    for (const row of await rows.all()) {
      await expect(row).not.toContainText('Running');
      await expect(row).toContainText(new RegExp(`Completed · ${TIME} to ${TIME}`));
    }
    await expect(page.getByText('Could not load activity')).toHaveCount(0);
  });
});

test.describe('BR-24: the run stays Running while a helper works', () => {
  test('TC-24.1: after the main agent stops, the run is Running and "ABC" shows on the list, the chip and the Current task line', async ({
    page,
  }) => {
    const s = await startRun(page, '--fake-activity-background');
    await waitForMainAgentStop(s.runId);
    expect((await runOf(page, s.runId)).status).toBe('running');

    await page.goto(listUrl(s));
    await expect(listRow(page, s)).toContainText('ABC');

    await openRun(page, s);
    await expect(chip(page)).toHaveAttribute('aria-label', /: ABC \(/);
    await expect(activitySection(page).getByText('Current task', { exact: false })).toBeVisible();
    await expect(activitySection(page)).toContainText('ABC');
  });

  test('TC-24.2: when every helper ended before the stop no chip shows and no item reads Running', async ({ page }) => {
    const s = await startRun(page, '--fake-activity');
    await waitForStatus(page, s.runId, 'idle');
    await openRun(page, s);
    await expect(chip(page)).toHaveCount(0);
    await expect(activitySection(page).getByRole('listitem').first()).toBeVisible();
    await expect(activitySection(page)).not.toContainText('Running');
  });
});

test.describe('BR-25: a question with and without a helper', () => {
  // The fake pod's question is always "Fake agent is waiting" (the declared text of its needs_input line).
  const QUESTION = 'Fake agent is waiting';

  test('TC-25.1: with a helper the row reads "Needs you: <question> (still on ABC)" and the chip "Still on ABC"', async ({
    page,
  }) => {
    const s = await startRun(page, '--fake-question-helper');
    await waitForStatus(page, s.runId, 'idle');
    await page.goto(listUrl(s));
    await expect(listRow(page, s)).toContainText(`Needs you: ${QUESTION} (still on ABC)`);
    await openRun(page, s);
    await expect(chip(page)).toHaveAttribute('aria-label', /^Still on: ABC \(/);
  });

  test('TC-25.2: with no helper the row reads "Needs you: <question>" with no suffix and no chip shows', async ({
    page,
  }) => {
    const s = await startRun(page, '--fake-question');
    await waitForStatus(page, s.runId, 'idle');
    await page.goto(listUrl(s));
    await expect(listRow(page, s)).toContainText(`Needs you: ${QUESTION}`);
    await expect(listRow(page, s)).not.toContainText('(still on');
    await openRun(page, s);
    await expect(chip(page)).toHaveCount(0);
  });
});

test.describe('BR-28: the run list task line', () => {
  // The case's task "ABC" is a helper, which the declared "Fake task" outranks while the main agent works, so the row
  // shows the declared task.
  test('TC-28.1: a member with run:read sees "Working on <task>" on the row of a running run', async ({ page }) => {
    const { handle, projectId } = await signInAndCreateProject(page);
    await page.goto(`/o/${handle}/p/${projectId}/runs`);
    await expect(page.getByRole('heading', { name: 'Runs', level: 1 })).toBeVisible();
    const seen = await watchAll(page, ['Working on Fake task']);
    const runId = await commentOnNewTicket(page, handle, projectId, '/code-review --fake-activity');
    startedRuns.push(runId);
    await expect.poll(seen, { timeout: 60_000, intervals: [200, 500] }).toBe(true);
  });
});
