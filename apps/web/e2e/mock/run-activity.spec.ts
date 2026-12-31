import { expect, test, type Locator, type Page } from '@playwright/test';
import { INVOICER_API, ORG, STOP_DONE_RUN, STOP_RUNNING_RUN } from './mock';

// The run page's activity: the header chip, the Activity section of the side panel and its live changes (BR-1, 3, 11,
// 13, 15, 22, 31). The activity GET is answered in the page (as `answerJson` does) so a case can hold it, fail it and
// then let it succeed; the stream's activity frames are delivered on the page's own run EventSource, in the wire shape
// the app parses (RunActivityEvent), as runs-paging.spec.ts does for the project stream.

const RUN = `/o/${ORG}/p/${INVOICER_API}/runs/${STOP_RUNNING_RUN}`;
const FINISHED_RUN = `/o/${ORG}/p/${INVOICER_API}/runs/${STOP_DONE_RUN}`;
const T0 = '2026-11-19T14:00:00.000Z';
const T1 = '2026-11-19T14:05:00.000Z';

type Status = 'running' | 'completed' | 'failed' | 'cancelled';
type Source = 'declared' | 'delegated' | 'observed';
type Capability = 'reported' | 'unsupported' | 'unknown';

interface Item {
  id: string;
  text: string;
  status: Status;
  source: Source;
  startedAt: string | null;
  endedAt: string | null;
}

interface Activity {
  currentTask: { text: string; source: Source } | null;
  tasks: Item[];
  subagents: Item[];
  background: Item[];
  capabilities: { tasks: Capability; subagents: Capability; background: Capability };
  capReached: boolean;
  rev: number;
}

type Answer = { kind: 'json'; body: unknown } | { kind: 'fail' } | { kind: 'pending' };

const item = (id: string, text: string, status: Status, source: Source = 'declared'): Item => ({
  id,
  text,
  status,
  source,
  startedAt: T0,
  endedAt: status === 'running' ? null : T1,
});

const activity = (over: Partial<Activity> = {}): Activity => ({
  currentTask: null,
  tasks: [],
  subagents: [],
  background: [],
  capabilities: { tasks: 'reported', subagents: 'reported', background: 'reported' },
  capReached: false,
  rev: 1,
  ...over,
});

/** Answers the run's activity GET (`answer`, changeable later with `setAnswer`) and records the page's EventSources. */
async function serveActivity(page: Page, answer: Answer): Promise<void> {
  await page.addInitScript((first) => {
    const state = window as unknown as { __activityAnswer: Answer; __eventSources: EventSource[] };
    state.__activityAnswer = first;
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const req = input instanceof Request ? input : undefined;
      const method = (init?.method ?? req?.method ?? 'GET').toUpperCase();
      const url = new URL(req ? req.url : String(input), window.location.href);
      if (method !== 'GET' || !/^\/api\/runs\/[^/]+\/activity$/.test(url.pathname)) return original(input, init);
      const current = state.__activityAnswer;
      if (current.kind === 'pending') return new Promise<Response>(() => undefined);
      if (current.kind === 'fail') {
        return new Response(
          JSON.stringify({ type: 'about:blank', title: 'Internal server error', status: 500, requestId: 'req-act-1' }),
          { status: 500, headers: { 'content-type': 'application/problem+json' } },
        );
      }
      return new Response(JSON.stringify(current.body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    };
    const Original = window.EventSource;
    const opened: EventSource[] = [];
    class Recording extends Original {
      constructor(target: string | URL, opts?: EventSourceInit) {
        super(target, opts);
        opened.push(this);
      }
    }
    window.EventSource = Recording;
    state.__eventSources = opened;
  }, answer);
}

async function setAnswer(page: Page, answer: Answer): Promise<void> {
  await page.evaluate((a) => {
    (window as unknown as { __activityAnswer: Answer }).__activityAnswer = a;
  }, answer);
}

const RUN_STREAM = String.raw`^/api/runs/[^/]+/events$`;

/** Waits until the run's event stream is open (a closed source does not count). */
async function streamOpen(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate((source) => {
        const all: EventSource[] = Reflect.get(window, '__eventSources');
        return all.filter((s) => new RegExp(source).test(new URL(s.url, location.href).pathname) && s.readyState !== 2)
          .length;
      }, RUN_STREAM),
    )
    .toBeGreaterThan(0);
}

/**
 * Waits for the run's open event stream, then delivers one frame on it: an `activity` message, or a dropped connection
 * (the source that reports the error is closed first, so the app reconnects on a new source).
 */
async function deliver(page: Page, frame: { event: 'activity'; data: unknown } | { event: 'drop' }): Promise<void> {
  await streamOpen(page);
  await page.evaluate(
    ([source, f]) => {
      const all: EventSource[] = Reflect.get(window, '__eventSources');
      const stream = all.find(
        (s) => new RegExp(source).test(new URL(s.url, location.href).pathname) && s.readyState !== 2,
      );
      if (!stream) throw new Error('the run event stream is not open');
      if (f.event === 'drop') {
        stream.close();
        stream.dispatchEvent(new Event('error'));
      } else stream.dispatchEvent(new MessageEvent('activity', { data: JSON.stringify(f.data) }));
    },
    [RUN_STREAM, frame] as const,
  );
}

const snapshot = (a: Activity) => ({ event: 'activity', data: { mode: 'snapshot', activity: a } }) as const;
const patch = (
  rev: number,
  items: (Item & { kind: 'task' | 'subagent' | 'background' })[],
  currentTask: Activity['currentTask'],
) => ({ event: 'activity', data: { mode: 'patch', rev, items, currentTask, capReached: false } }) as const;

async function open(page: Page, a: Activity, run: string = RUN): Promise<void> {
  await serveActivity(page, { kind: 'json', body: a });
  await page.goto(run);
}

const chip = (page: Page): Locator => page.getByRole('group', { name: /^(Working on|Still on): / });
test.describe('BR-1: the declared task in the header chip', () => {
  test('TC-1.1: an in-progress declared task shows in the chip with the label Declared', async ({ page }) => {
    await open(
      page,
      activity({
        currentTask: { text: 'Write tests', source: 'declared' },
        tasks: [item('t1', 'Write tests', 'running')],
      }),
    );
    const c = page.getByRole('group', { name: 'Working on: Write tests (Declared)' });
    await expect(c).toBeVisible();
    await expect(c).toContainText('Working on');
    await expect(c).toContainText('Write tests');
    await expect(c).toContainText('Declared');
  });

  test('TC-1.2: the chip no longer shows the task once the stream pushes it completed', async ({ page }) => {
    await open(
      page,
      activity({
        currentTask: { text: 'Write tests', source: 'declared' },
        tasks: [item('t1', 'Write tests', 'running')],
      }),
    );
    await expect(page.getByRole('group', { name: 'Working on: Write tests (Declared)' })).toBeVisible();
    await deliver(page, patch(2, [{ ...item('t1', 'Write tests', 'completed'), kind: 'task' }], null));
    await expect(page.getByRole('group', { name: /Write tests \(Declared\)/ })).toHaveCount(0);
  });
});

test.describe('BR-3: the observed action in the header chip', () => {
  test('TC-3.1: with no declared task and no running subagent the chip shows the latest action as Observed', async ({
    page,
  }) => {
    await open(page, activity({ currentTask: { text: 'Reading README', source: 'observed' } }));
    const c = page.getByRole('group', { name: 'Working on: Reading README (Observed)' });
    await expect(c).toBeVisible();
    await expect(c).toContainText('Working on');
    await expect(c).toContainText('Reading README');
    await expect(c).toContainText('Observed');
  });

  test('TC-3.2: a declared task wins: the chip shows it, never the observed action or its label', async ({ page }) => {
    await open(
      page,
      activity({
        currentTask: { text: 'Write tests', source: 'declared' },
        tasks: [item('t1', 'Write tests', 'running')],
        // Stand-in for the observed latest tool action (the product never lists it in background: buildActivity
        // feeds the action only into currentTask). The declared task outranks it in the chip.
        background: [item('a1', 'Reading README', 'running', 'observed')],
      }),
    );
    const c = chip(page);
    await expect(c).toHaveCount(1);
    await expect(c).toContainText('Write tests');
    await expect(c).toContainText('Declared');
    await expect(c).not.toContainText('Reading README');
    await expect(c.getByText('Observed')).toHaveCount(0);
  });
});

test.describe('BR-11: loading, empty and error states of the Activity section', () => {
  test('TC-11.1: while the request is held the section shows four skeleton lines and no chip', async ({ page }) => {
    await serveActivity(page, { kind: 'pending' });
    await page.goto(RUN);
    const loading = page.getByRole('status', { name: 'Loading activity' });
    await expect(loading).toBeVisible();
    await expect(loading.locator('[data-skeleton-line]')).toHaveCount(4);
    await expect(chip(page)).toHaveCount(0);
  });

  test('TC-11.2: no current task and every kind supported and empty shows "No activity reported yet"', async ({
    page,
  }) => {
    await open(page, activity());
    await expect(page.getByText('No activity reported yet')).toBeVisible();
    await expect(chip(page)).toHaveCount(0);
  });

  test('TC-11.3: a failed request shows the error banner with the request id and Retry; the page still shows', async ({
    page,
  }) => {
    await serveActivity(page, { kind: 'fail' });
    await page.goto(RUN);
    await expect(page.getByText('Could not load activity')).toBeVisible();
    await expect(page.getByText('The activity could not be loaded. Request req-act-1')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toBeVisible();
  });

  test('TC-11.4: Retry after the request succeeds removes the banner and shows the activity items', async ({
    page,
  }) => {
    await serveActivity(page, { kind: 'fail' });
    await page.goto(RUN);
    await expect(page.getByText('Could not load activity')).toBeVisible();
    await setAnswer(page, { kind: 'json', body: activity({ tasks: [item('t1', 'Write tests', 'running')] }) });
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect(page.getByText('Could not load activity')).toHaveCount(0);
    await expect(page.getByText('Write tests')).toBeVisible();
  });
});

test.describe('BR-13: the activity while the stream reconnects', () => {
  const two = () =>
    activity({
      currentTask: { text: 'Write tests', source: 'declared' },
      tasks: [item('t1', 'Write tests', 'running'), item('t2', 'Read the docs', 'completed')],
    });
  const NOTE = 'May be out of date while reconnecting';

  test('TC-13.1: a dropped stream keeps the 2 items and shows the out-of-date note', async ({ page }) => {
    await open(page, two());
    await expect(page.getByText('Read the docs')).toBeVisible();
    await deliver(page, { event: 'drop' });
    await expect(page.getByText(NOTE)).toBeVisible();
    await expect(page.getByText('Write tests', { exact: true }).first()).toBeVisible();
    await expect(page.getByRole('list', { name: 'Activity' }).locator('[data-kind="task"]')).toHaveCount(2);
  });

  test('TC-13.2: the reconnect snapshot removes the note and shows each item once', async ({ page }) => {
    await open(page, two());
    await expect(page.getByText('Read the docs')).toBeVisible();
    await deliver(page, { event: 'drop' });
    await expect(page.getByText(NOTE)).toBeVisible();
    await deliver(page, snapshot({ ...two(), rev: 2 }));
    await expect(page.getByText(NOTE)).toHaveCount(0);
    await expect(page.getByRole('list', { name: 'Activity' }).locator('[data-kind="task"]')).toHaveCount(2);
    await expect(page.getByText('Read the docs')).toHaveCount(1);
  });

  test('TC-13.3: a live stream with no event for a while shows no note', async ({ page }) => {
    await page.clock.install();
    await open(page, two());
    await expect(page.getByText('Read the docs')).toBeVisible();
    await streamOpen(page);
    // About a minute passes with no stream event: a timer-based stale flag would show the note by now.
    await page.clock.fastForward('01:00');
    await expect(page.getByText(NOTE)).toHaveCount(0);
  });
});

test.describe('BR-15: live changes without a reload', () => {
  const subagents = (page: Page) => page.getByRole('list', { name: 'Activity' }).locator('[data-kind="subagent"]');

  test('TC-15.1: a started subagent appears as Running and the count shows 1 and 1 active', async ({ page }) => {
    await open(page, activity());
    await expect(page.getByText('No activity reported yet')).toBeVisible();
    await deliver(page, patch(2, [{ ...item('sa1', 'Review diff', 'running', 'delegated'), kind: 'subagent' }], null));
    const row = subagents(page).filter({ hasText: 'Review diff' });
    await expect(row).toContainText('Running');
    await expect(page.getByRole('status').filter({ hasText: 'active' })).toHaveText(/1 subagent, 1 active/);
  });

  test('TC-15.2: a completed subagent closes with a time range and the count shows 1 and 0 active', async ({
    page,
  }) => {
    await open(page, activity());
    await deliver(page, patch(2, [{ ...item('sa1', 'Review diff', 'running', 'delegated'), kind: 'subagent' }], null));
    await expect(page.getByRole('status').filter({ hasText: 'active' })).toHaveText(/1 subagent, 1 active/);
    await deliver(
      page,
      patch(3, [{ ...item('sa1', 'Review diff', 'completed', 'delegated'), kind: 'subagent' }], null),
    );
    const row = subagents(page).filter({ hasText: 'Review diff' });
    await expect(row).toContainText(/Completed · .+ to .+/);
    await expect(page.getByRole('status').filter({ hasText: 'active' })).toHaveText(/1 subagent, 0 active/);
  });

  test('TC-15.3: the chip changes from task A to task B with no reload', async ({ page }) => {
    await open(page, activity({ currentTask: { text: 'A', source: 'declared' }, tasks: [item('a', 'A', 'running')] }));
    await expect(page.getByRole('group', { name: 'Working on: A (Declared)' })).toBeVisible();
    await page.evaluate(() => {
      Object.defineProperty(window, '__keptAlive', { value: true });
    });
    await deliver(
      page,
      patch(
        2,
        [
          { ...item('a', 'A', 'completed'), kind: 'task' },
          { ...item('b', 'B', 'running'), kind: 'task' },
        ],
        { text: 'B', source: 'declared' },
      ),
    );
    await expect(page.getByRole('group', { name: 'Working on: B (Declared)' })).toBeVisible();
    await expect(page.getByRole('group', { name: 'Working on: A (Declared)' })).toHaveCount(0);
    expect(await page.evaluate(() => Reflect.get(window, '__keptAlive'))).toBe(true);
  });
});

test.describe('BR-22: a run from before the feature', () => {
  test('TC-22.1: the section reads "No activity reported yet" once: no error, no 0, no chip', async ({ page }) => {
    await open(
      page,
      activity({ capabilities: { tasks: 'unknown', subagents: 'unknown', background: 'unknown' }, rev: 0 }),
      FINISHED_RUN,
    );
    await expect(page.getByText('No activity reported yet')).toHaveCount(1);
    await expect(page.getByText('Could not load activity')).toHaveCount(0);
    await expect(chip(page)).toHaveCount(0);
    await expect(page.getByText(/^0$/)).toHaveCount(0);
  });

  test('TC-22.2: a provider that cannot report tasks and background adds no per-kind note', async ({ page }) => {
    await open(
      page,
      activity({ capabilities: { tasks: 'unsupported', subagents: 'reported', background: 'unsupported' } }),
    );
    await expect(page.getByText('Not reported by this provider')).toHaveCount(0);
  });
});

test.describe('tier1 BR-10: an agent that reports no activity', () => {
  const NOT_REPORTED = 'Activity is not reported by this agent';
  const NOTHING_YET = 'No activity reported yet';
  const none = { tasks: 'unsupported', subagents: 'unsupported', background: 'unsupported' } as const;

  test('TC-10.1: with all three kinds unsupported and no current task the panel says it is not reported', async ({
    page,
  }) => {
    await open(page, activity({ capabilities: none }));
    await expect(page.getByText(NOT_REPORTED, { exact: true })).toBeVisible();
    await expect(page.getByText(NOTHING_YET)).toHaveCount(0);
  });

  test('TC-10.2: with all three kinds unsupported and a current task the task shows, not the line', async ({
    page,
  }) => {
    await open(page, activity({ currentTask: { text: 'Write tests', source: 'declared' }, capabilities: none }));
    await expect(page.getByText('Current task · Declared')).toBeVisible();
    await expect(page.getByText('Write tests', { exact: true }).first()).toBeVisible();
    await expect(page.getByText(NOT_REPORTED)).toHaveCount(0);
  });

  test('TC-10.3: an agent that reports subagents, with none so far, reads "No activity reported yet"', async ({
    page,
  }) => {
    await open(page, activity({ capabilities: { ...none, subagents: 'reported' } }));
    await expect(page.getByText(NOTHING_YET, { exact: true })).toBeVisible();
    await expect(page.getByText(NOT_REPORTED)).toHaveCount(0);
  });

  test('TC-10.4: a run from before the activity feature reads "No activity reported yet"', async ({ page }) => {
    await open(
      page,
      activity({ capabilities: { tasks: 'unknown', subagents: 'unknown', background: 'unknown' }, rev: 0 }),
      FINISHED_RUN,
    );
    await expect(page.getByText(NOTHING_YET, { exact: true })).toBeVisible();
    await expect(page.getByText(NOT_REPORTED)).toHaveCount(0);
  });
});

test.describe('tier1 BR-21: an agent that reports only some kinds', () => {
  const list = (page: Page) => page.getByRole('list', { name: 'Activity' });
  const ofKind = (page: Page, kind: 'task' | 'subagent' | 'background') => list(page).locator(`[data-kind="${kind}"]`);
  async function expectNoNoteAndNoZero(page: Page): Promise<void> {
    const section = page.locator('section').filter({ has: page.getByText('Activity', { exact: true }) });
    await expect(section.getByText(/not reported/i)).toHaveCount(0);
    await expect(section.getByText(/^0$/)).toHaveCount(0);
    await expect(section.getByText(/\b0 (tasks?|background)/i)).toHaveCount(0);
  }

  test('TC-21.1: subagents only: the two subagent items show, with no note and no 0 for the others', async ({
    page,
  }) => {
    await open(
      page,
      activity({
        subagents: [
          item('sa1', 'Review diff', 'running', 'delegated'),
          item('sa2', 'Read the docs', 'completed', 'delegated'),
        ],
        capabilities: { tasks: 'unsupported', subagents: 'reported', background: 'unsupported' },
      }),
    );
    await expect(ofKind(page, 'subagent')).toHaveCount(2);
    await expect(list(page)).toContainText('Review diff');
    await expect(list(page)).toContainText('Read the docs');
    await expect(ofKind(page, 'task')).toHaveCount(0);
    await expect(ofKind(page, 'background')).toHaveCount(0);
    await expectNoNoteAndNoZero(page);
  });

  test('TC-21.2: tasks and subagents, not background jobs: both show, with no note and no 0', async ({ page }) => {
    await open(
      page,
      activity({
        tasks: [item('t1', 'Write tests', 'running')],
        subagents: [item('sa1', 'Review diff', 'completed', 'delegated')],
        capabilities: { tasks: 'reported', subagents: 'reported', background: 'unsupported' },
      }),
    );
    await expect(ofKind(page, 'task')).toContainText('Write tests');
    await expect(ofKind(page, 'subagent')).toContainText('Review diff');
    await expect(ofKind(page, 'background')).toHaveCount(0);
    await expectNoNoteAndNoZero(page);
  });
});

test.describe('BR-31: a Codex-like run', () => {
  const codex = (goal: boolean) =>
    activity({
      currentTask: goal ? { text: 'Ship the fix', source: 'declared' } : null,
      subagents: [item('s1', '', 'running', 'delegated'), item('s2', '', 'running', 'delegated')],
      capabilities: { tasks: 'unsupported', subagents: 'reported', background: 'unsupported' },
    });

  test('TC-31.1: no Tasks or Background notes; subagents are named Subagent 1 and 2', async ({ page }) => {
    await open(page, codex(true));
    await expect(page.getByText('Not reported by this provider')).toHaveCount(0);
    const list = page.getByRole('list', { name: 'Activity' });
    await expect(list.locator('[data-kind="task"]')).toHaveCount(0);
    await expect(list.locator('[data-kind="background"]')).toHaveCount(0);
    await expect(list.locator('[data-kind="subagent"]')).toHaveCount(2);
    await expect(list).toContainText('Subagent 1');
    await expect(list).toContainText('Subagent 2');
  });

  test('TC-31.2: the goal shows as the declared task in the chip and the Current task line, not as a Tasks row', async ({
    page,
  }) => {
    await open(page, codex(true));
    await expect(page.getByRole('group', { name: 'Working on: Ship the fix (Declared)' })).toBeVisible();
    await expect(page.getByText('Current task · Declared')).toBeVisible();
    await expect(page.getByText('Ship the fix', { exact: true })).toHaveCount(2);
    await expect(page.getByRole('list', { name: 'Activity' }).locator('[data-kind="task"]')).toHaveCount(0);
  });

  test('TC-31.3: with no goal the list names no provider and shows no per-kind notes', async ({ page }) => {
    await open(page, codex(false));
    await expect(page.getByText('Not reported by this provider')).toHaveCount(0);
    await expect(chip(page)).toHaveCount(0);
    expect(await page.getByRole('list', { name: 'Activity' }).innerText()).not.toMatch(/codex|openai|claude|opencode/i);
  });
});

test.describe('The Activity section collapses and expands', () => {
  test('hiding the section removes the list and showing it again restores the same rows in the same order', async ({
    page,
  }) => {
    await open(
      page,
      activity({
        tasks: [item('t1', 'Write tests', 'running')],
        subagents: [{ ...item('sa1', 'Review diff', 'completed', 'delegated'), startedAt: T1 }],
      }),
    );
    const list = page.getByRole('list', { name: 'Activity' });
    const rows = list.locator('li');
    await expect(rows).toHaveCount(2);
    const before = await rows.allInnerTexts();
    const section = page.locator('section').filter({ has: page.getByText('Activity', { exact: true }) });
    const toggle = section.getByRole('button', { name: 'Hide Activity', exact: true });
    await expect(toggle).toHaveAttribute('aria-expanded', 'true');
    await toggle.click();
    await expect(list).toBeHidden();
    const show = section.getByRole('button', { name: 'Show Activity', exact: true });
    await expect(show).toHaveAttribute('aria-expanded', 'false');
    await show.click();
    await expect(section.getByRole('button', { name: 'Hide Activity', exact: true })).toHaveAttribute(
      'aria-expanded',
      'true',
    );
    await expect(rows).toHaveCount(2);
    expect(await rows.allInnerTexts()).toEqual(before);
  });
});

test('the Activity list scrolls with its section, not in a box of its own', async ({ page }) => {
  const tasks = Array.from({ length: 30 }, (_, i) => item(`t${i}`, `Task ${i}`, 'completed'));
  await open(page, activity({ tasks }));
  const body = page.getByRole('region', { name: 'Activity', exact: true });
  await expect(body.getByRole('list', { name: 'Activity' })).toBeVisible();
  await expect(body).toHaveAttribute('tabindex', '0');
  const inner = await body.evaluate(
    (el) =>
      Array.from(el.querySelectorAll('*')).filter((n) => ['auto', 'scroll'].includes(getComputedStyle(n).overflowY))
        .length,
  );
  expect(inner).toBe(0);
});
