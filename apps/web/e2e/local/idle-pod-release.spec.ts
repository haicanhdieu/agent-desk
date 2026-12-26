import { randomInt } from 'node:crypto';
import { appendFile } from 'node:fs/promises';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { ProjectDto, RunLogResponse } from '@agentdesk/contracts';
import {
  API,
  FAKE_STATE_DIR,
  asPlatformAdmin,
  commentOn,
  commentOnNewTicket,
  createBareProject,
  deskAgentUrl,
  endLiveRuns,
  newPluginOrg,
  ok,
  podInput,
  podLogLines,
  postFakeComment,
  runHeader,
  runOf,
  signInAndCreateProject,
  touchPodFile,
  waitForStatus,
  type PluginOrg,
} from './helpers';
import { REPO_P1, REPO_P2, buildCast, disposeCast, providerUserOf, type Actor, type Cast } from './rbac-cast';

/*
 * Idle pod release (#692), local e2e: settings, idle release, countdown, Keep session, permissions and ticket replies
 * (BR-1 to BR-21, BR-32 and BR-36; the mock-only cases are in e2e/mock/idle-countdown.spec.ts).
 *
 * The stack must run with the default RUN_IDLE_END_SECONDS (unset): any other value overrides the project's idle time,
 * which these cases set through the project API. So do not run this spec on the short-idle stack of run.spec.ts.
 *
 * Fake pod seams used here: `--fake-done`, `--fake-long-turn` (a turn stays open until `release-turn`), a line appended
 * to the pod's `pane` (output with no agent state change) and the runner's `agentdesk: state ...` lines appended to the
 * pod's `log` (an agent that goes back to work by itself: the fake pod only starts a turn on typed input).
 */
test.describe.configure({ timeout: 240_000 });

test.beforeAll(async ({ request }) => {
  const ready = await request.get(`${API}/readyz`).catch(() => null);
  expect(ready?.ok(), `${API}/readyz is not ready: start the stack with \`pnpm dev\` at the repo root`).toBe(true);
});

const IDLE_ERROR = 'Idle runs must pause after 30 to 600 whole seconds';
const USED_UP = 'Kept twice in a row. Type in the terminal to keep the session.';

const idleField = (page: Page) => page.getByLabel('Pause idle runs after');
const keptField = (page: Page) => page.getByLabel('Finished runs to keep');
const requeueBox = (page: Page) => page.getByRole('checkbox', { name: /^Auto requeue/ });
const timer = (page: Page) => page.getByRole('main').getByRole('timer');
const keep = (page: Page) => page.getByRole('button', { name: 'Keep session' });
const pausesAt = (page: Page) => page.getByText(/^Pauses at \d\d:\d\d:\d\d$/);
const terminal = (page: Page) => page.getByRole('group', { name: 'Claude Code terminal' });
const status = (page: Page, label: string) => runHeader(page).getByText(label, { exact: true });
const resumeButton = (page: Page) => page.getByRole('button', { name: 'Resume', exact: true });
const reopenButton = (page: Page) => page.getByRole('button', { name: 'Reopen session' });

const limitsUrl = (handle: string, projectId: string) => `${deskAgentUrl(handle, projectId)}?tab=limits`;

async function openLimits(page: Page, handle: string, projectId: string): Promise<void> {
  await page.goto(limitsUrl(handle, projectId));
  await expect(page.getByRole('heading', { name: 'Limits', level: 1 })).toBeVisible({ timeout: 30_000 });
  await expect(idleField(page)).toBeVisible();
}

async function saveLimits(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Save limits' }).click();
}

async function saveAndReload(page: Page): Promise<void> {
  await saveLimits(page);
  await expect(page.getByText('Limits saved')).toBeVisible();
  await page.reload();
  await expect(idleField(page)).toBeVisible({ timeout: 30_000 });
}

async function projectOf(api: Page['request'], projectId: string): Promise<ProjectDto> {
  return ProjectDto.parse(await ok(await api.get(`/api/projects/${projectId}`), 200, 'project'));
}

async function setIdle(api: Page['request'], projectId: string, idleEndSeconds: number): Promise<void> {
  await ok(await api.patch(`/api/projects/${projectId}`, { data: { idleEndSeconds } }), 200, 'set the idle time');
}

/** One signed-in owner with a project of the given idle time, shared by the cases of a describe. */
interface World {
  context: BrowserContext;
  page: Page;
  handle: string;
  projectId: string;
}

async function openWorld(browser: Browser, idleEndSeconds: number): Promise<World> {
  const context = await browser.newContext();
  const page = await context.newPage();
  const { handle, projectId } = await signInAndCreateProject(page);
  await setIdle(page.request, projectId, idleEndSeconds);
  return { context, page, handle, projectId };
}

interface Started {
  runId: string;
  url: string;
  ticket: number;
}

/** A new ticket with a `/code-review` comment (plus fake pod flags): the run it starts. */
async function startRun(w: World, flags = ''): Promise<Started> {
  const runId = await commentOnNewTicket(w.page, w.handle, w.projectId, `/code-review ${flags}`.trim());
  const run = await runOf(w.page, runId);
  return {
    runId,
    url: `/o/${w.handle}/p/${w.projectId}/runs/${run.number}`,
    ticket: Number.parseInt((run.ticket?.ref ?? '').replace(/^#/, ''), 10),
  };
}

/** The server's idle deadline as epoch milliseconds, once the run has one. */
async function deadlineOf(page: Pick<Page, 'request'>, runId: string): Promise<number> {
  await expect
    .poll(async () => (await runOf(page, runId)).idleEndsAt, { timeout: 30_000, message: 'the run has a deadline' })
    .not.toBeNull();
  return Date.parse((await runOf(page, runId)).idleEndsAt ?? '');
}

/** Waits until `atMs` has passed, plus a margin for the worker to have acted on it. */
async function passTime(atMs: number, marginMs = 5_000): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, atMs - Date.now()) + marginMs));
}

/**
 * The run page in a new tab whose terminal socket never reaches the server, so it is open with no terminal attached. A
 * socket route cannot be removed again, so the describe's shared page is not used. The caller closes the tab.
 */
async function openWithoutTerminal(w: World, url: string): Promise<Page> {
  const tab = await w.context.newPage();
  await tab.routeWebSocket(/\/terminal(\?|$)/, () => undefined);
  await tab.goto(url);
  return tab;
}

async function connectTerminal(page: Page): Promise<void> {
  await expect(terminal(page)).toContainText('Fake Claude Code', { timeout: 30_000 });
}

/** Types one character (no Enter, so it starts no turn) and waits until the pod has it. */
async function typeCharacter(page: Page, runId: string, char: string): Promise<void> {
  await terminal(page).click();
  await page.keyboard.type(char);
  await expect.poll(() => podInput(runId), { timeout: 15_000 }).toContain(char);
}

/** The countdown on screen as seconds, or null while there is none. */
async function countdownSeconds(page: Page): Promise<number | null> {
  if ((await timer(page).count()) === 0) return null;
  const [minutes, seconds] = ((await timer(page).textContent()) ?? '').split(':').map(Number);
  return (minutes ?? 0) * 60 + (seconds ?? 0);
}

async function waitCountdownAtMost(page: Page, seconds: number): Promise<void> {
  await expect
    .poll(async () => (await countdownSeconds(page)) ?? Number.MAX_SAFE_INTEGER, { timeout: 90_000 })
    .toBeLessThanOrEqual(seconds);
}

async function waitCountdownAtLeast(page: Page, seconds: number): Promise<void> {
  await expect
    .poll(async () => (await countdownSeconds(page)) ?? -1, { timeout: 30_000 })
    .toBeGreaterThanOrEqual(seconds);
}

/** A line the runner would print, appended to the pod's log. */
async function printFromPod(runId: string, line: string): Promise<void> {
  await appendFile(`${FAKE_STATE_DIR}/kube/run-${runId}/log`, `${line}\n`);
}

const agentWorks = (runId: string) => printFromPod(runId, 'agentdesk: state working');
const agentAsks = (runId: string) =>
  printFromPod(
    runId,
    `agentdesk: state needs_input declared ${Buffer.from('Fake agent is waiting').toString('base64')}`,
  );

/** A `--fake-long-turn` run is working until this ends its first turn; the run then waits for an answer. */
async function endFirstTurn(page: Page, runId: string): Promise<void> {
  await expect.poll(async () => (await podLogLines(runId)).includes('agentdesk: state working')).toBe(true);
  await touchPodFile(runId, 'release-turn');
  await waitForStatus(page, runId, 'idle');
}

/** How often the agent has asked for input, from the run log. */
async function questionsAsked(page: Page, runId: string): Promise<number> {
  const log = RunLogResponse.parse(await ok(await page.request.get(`/api/runs/${runId}/log`), 200, 'run log'));
  return log.items.filter(
    (e) => e.type === 'lifecycle' && e.payload['kind'] === 'agent_state' && e.payload['state'] === 'needs_input',
  ).length;
}

/** Keep session through the API, waiting until the deadline has moved. */
async function keepByApi(page: Pick<Page, 'request'>, runId: string): Promise<void> {
  const before = await deadlineOf(page, runId);
  await ok(await page.request.post(`/api/runs/${runId}/session-extensions`), 202, 'keep session');
  await expect.poll(() => deadlineOf(page, runId), { timeout: 30_000 }).toBeGreaterThan(before);
}

/** Presses "Keep session" and waits until "Pauses at" shows a later time. */
async function pressKeep(page: Page): Promise<void> {
  const before = (await pausesAt(page).textContent()) ?? '';
  // "Pauses at" has second resolution: let a second pass so the new time differs.
  await page.waitForTimeout(2_000);
  await keep(page).click();
  await expect(pausesAt(page)).not.toHaveText(before, { timeout: 30_000 });
}

test.describe('project limits', () => {
  let org: PluginOrg;

  test.beforeEach(async ({ browser }) => {
    const pa = await asPlatformAdmin();
    try {
      org = await newPluginOrg(browser, pa);
    } finally {
      await pa.dispose();
    }
    await openLimits(org.page, org.handle, org.projectId);
  });
  test.afterEach(async () => {
    await org.close();
  });

  for (const [id, value] of [
    ['TC-1.1', '120'],
    ['TC-1.2', '30'],
    ['TC-1.3', '600'],
  ] as const) {
    test(`${id}: an idle time of ${value} seconds is saved and shown after a reload`, async () => {
      await idleField(org.page).fill(value);
      await saveAndReload(org.page);
      await expect(idleField(org.page)).toHaveValue(value);
    });
  }

  for (const [id, value] of [
    ['TC-2.1', '29'],
    ['TC-2.2', '601'],
    ['TC-2.3', '45.5'],
  ] as const) {
    test(`${id}: an idle time of ${value} is refused with a field error and nothing is saved`, async () => {
      await expect(idleField(org.page)).toHaveValue('300');
      await idleField(org.page).fill(value);
      await saveLimits(org.page);
      await expect(org.page.getByText(IDLE_ERROR)).toBeVisible();
      await expect(idleField(org.page)).toHaveValue(value);
      await org.page.reload();
      await expect(idleField(org.page)).toHaveValue('300', { timeout: 30_000 });
    });
  }

  test('TC-3.1: a project that never set the idle time shows 300 seconds', async () => {
    await expect(idleField(org.page)).toHaveValue('300');
    await expect(org.page.getByRole('region', { name: 'Limits' }).getByText('seconds', { exact: true })).toBeVisible();
  });

  test('TC-32.1: "Finished runs to keep" is saved for its own project only', async () => {
    const { projectId: second } = await createBareProject(org.page);
    await expect(keptField(org.page)).toHaveValue('10');
    await keptField(org.page).fill('25');
    await saveAndReload(org.page);
    await expect(keptField(org.page)).toHaveValue('25');
    await openLimits(org.page, org.handle, second);
    await expect(keptField(org.page)).toHaveValue('10');
  });

  test('TC-32.2: 0 finished runs to keep is saved as unlimited', async () => {
    await keptField(org.page).fill('0');
    await saveAndReload(org.page);
    await expect(keptField(org.page)).toHaveValue(/^0?$/);
  });

  test('TC-32.3: a cleared "Finished runs to keep" is saved as unlimited', async () => {
    await keptField(org.page).fill('');
    await saveAndReload(org.page);
    await expect(keptField(org.page)).toHaveValue(/^0?$/);
  });

  for (const [id, value] of [
    ['TC-32.4', '-1'],
    ['TC-32.5', '2.5'],
  ] as const) {
    test(`${id}: ${value} finished runs to keep is refused with a field error and nothing is saved`, async () => {
      await expect(keptField(org.page)).toHaveValue('10');
      await keptField(org.page).fill(value);
      await saveLimits(org.page);
      await expect(keptField(org.page)).toHaveAttribute('aria-invalid', 'true');
      await expect(keptField(org.page)).toHaveValue(value);
      await org.page.reload();
      await expect(keptField(org.page)).toHaveValue('10', { timeout: 30_000 });
    });
  }

  test('TC-36.1: "Auto requeue" is unchecked on a project that never changed it', async () => {
    await expect(requeueBox(org.page)).not.toBeChecked();
  });

  test('TC-36.2: checking "Auto requeue" persists', async () => {
    await requeueBox(org.page).check();
    await saveAndReload(org.page);
    await expect(requeueBox(org.page)).toBeChecked();
  });

  test('TC-36.3: unchecking a saved "Auto requeue" persists', async () => {
    await requeueBox(org.page).check();
    await saveAndReload(org.page);
    await requeueBox(org.page).uncheck();
    await saveAndReload(org.page);
    await expect(requeueBox(org.page)).not.toBeChecked();
  });
});

test.describe('idle time 30 seconds', () => {
  let w: World;

  test.beforeAll(async ({ browser }) => {
    w = await openWorld(browser, 30);
  });
  test.afterEach(async () => {
    await endLiveRuns(w.page);
  });
  test.afterAll(async () => {
    await w?.context.close();
  });

  test('TC-4.1: a waiting run with no terminal open shows Paused and offers Resume', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    const tab = await openWithoutTerminal(w, run.url);
    await expect(status(tab, 'Paused')).toBeVisible({ timeout: 90_000 });
    await expect(resumeButton(tab)).toBeVisible();
    await tab.close();
  });

  test('TC-5.1: a waiting run with an open terminal and nobody typing shows Paused and offers Resume', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await w.page.goto(run.url);
    await connectTerminal(w.page);
    await expect(status(w.page, 'Paused')).toBeVisible({ timeout: 90_000 });
    await expect(resumeButton(w.page)).toBeVisible();
  });

  test('TC-6.1: a done run left alone shows Succeeded and offers Reopen', async () => {
    const run = await startRun(w, '--fake-done');
    await waitForStatus(w.page, run.runId, 'done');
    await waitForStatus(w.page, run.runId, 'succeeded', 90_000);
    await w.page.goto(run.url);
    await expect(status(w.page, 'Succeeded')).toBeVisible();
    await expect(reopenButton(w.page)).toBeEnabled();
  });

  test('TC-6.2: a done run with an open terminal and nobody typing shows Succeeded and offers Reopen', async () => {
    const run = await startRun(w, '--fake-done');
    await waitForStatus(w.page, run.runId, 'done');
    await w.page.goto(run.url);
    await connectTerminal(w.page);
    await expect(status(w.page, 'Succeeded')).toBeVisible({ timeout: 90_000 });
    await expect(reopenButton(w.page)).toBeEnabled();
  });

  test('TC-7.1: an idle reopened session ends as Succeeded with Reopen and never shows Paused', async () => {
    const run = await startRun(w, '--fake-done');
    await waitForStatus(w.page, run.runId, 'done');
    await ok(await w.page.request.post(`/api/runs/${run.runId}/finish`), 202, 'finish');
    await waitForStatus(w.page, run.runId, 'succeeded');
    await w.page.goto(run.url);
    await reopenButton(w.page).click();
    // The reopened session is live once the run shows done again.
    await waitForStatus(w.page, run.runId, 'done');
    await connectTerminal(w.page);

    const seen = new Set<string>();
    await expect
      .poll(
        async () => {
          const now = (await runOf(w.page, run.runId)).status;
          seen.add(now);
          return now;
        },
        { timeout: 90_000, intervals: [500] },
      )
      .toBe('succeeded');
    expect([...seen]).not.toContain('paused');
    await expect(status(w.page, 'Succeeded')).toBeVisible();
    await expect(reopenButton(w.page)).toBeEnabled();
  });

  test('TC-10.1: a working agent is not paused and shows no countdown', async () => {
    const run = await startRun(w, '--fake-long-turn');
    await waitForStatus(w.page, run.runId, 'running');
    await w.page.goto(run.url);
    await connectTerminal(w.page);
    await w.page.waitForTimeout(45_000);
    await expect(status(w.page, 'Running')).toBeVisible();
    await expect(timer(w.page)).toHaveCount(0);
    await expect(status(w.page, 'Paused')).toHaveCount(0);
  });

  test('TC-12.4: with an idle time under a minute the countdown shows straight away', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await w.page.goto(run.url);
    await expect(w.page.getByText(/This run pauses in \d:\d\d/)).toBeVisible();
    expect(await countdownSeconds(w.page)).toBeLessThanOrEqual(30);
  });

  test('TC-14.1: after two presses in a row "Keep session" is disabled and says why', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await w.page.goto(run.url);
    await pressKeep(w.page);
    await expect(keep(w.page)).toBeEnabled();
    await pressKeep(w.page);
    await expect(keep(w.page)).toBeDisabled();
    await expect(w.page.getByText(USED_UP)).toBeVisible();
  });

  test('TC-14.2: a third Keep session request answers 409 and the run pauses when the countdown ends', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await keepByApi(w.page, run.runId);
    await keepByApi(w.page, run.runId);
    const deadline = await deadlineOf(w.page, run.runId);

    const third = await w.page.request.post(`/api/runs/${run.runId}/session-extensions`);
    expect(third.status(), await third.text()).toBe(409);
    expect(await deadlineOf(w.page, run.runId)).toBe(deadline);
    await waitForStatus(w.page, run.runId, 'paused', 90_000);
  });

  test('TC-21.2: a reply is delivered once a run that was typed into has paused', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await w.page.goto(run.url);
    await connectTerminal(w.page);
    await typeCharacter(w.page, run.runId, 'z');
    await waitForStatus(w.page, run.runId, 'paused', 90_000);

    const reply = await commentOn(w.page, w.projectId, run.ticket, '/reply use option A');
    expect(reply.outcome).toBe('reply_delivered');
    await expect
      .poll(async () => (await runOf(w.page, run.runId)).status, { timeout: 90_000, intervals: [200, 500] })
      .not.toBe('paused');
    await expect(terminal(w.page)).toContainText('use option A', { timeout: 60_000 });
  });
});

test.describe('idle time 60 seconds', () => {
  let w: World;

  test.beforeAll(async ({ browser }) => {
    w = await openWorld(browser, 60);
  });
  test.afterEach(async () => {
    await endLiveRuns(w.page);
  });
  test.afterAll(async () => {
    await w?.context.close();
  });

  /** A waiting run with its page and terminal open. */
  async function waitingWithTerminal(flags = ''): Promise<Started> {
    const run = await startRun(w, flags);
    await waitForStatus(w.page, run.runId, flags.includes('--fake-done') ? 'done' : 'idle');
    await w.page.goto(run.url);
    await connectTerminal(w.page);
    return run;
  }

  for (const [id, kind, flags, label] of [
    ['TC-8.1', 'waiting', '', 'Needs you'],
    ['TC-8.2', 'done', '--fake-done', 'Done'],
  ] as const) {
    test(`${id}: typing in the terminal of a ${kind} run restarts the countdown`, async () => {
      const run = await waitingWithTerminal(flags);
      const earlier = await deadlineOf(w.page, run.runId);
      await waitCountdownAtMost(w.page, 30);
      await typeCharacter(w.page, run.runId, 'k');
      await waitCountdownAtLeast(w.page, 50);
      await passTime(earlier);
      await expect(status(w.page, label)).toBeVisible();
    });
  }

  test('TC-9.1: opening and closing a terminal does not move "Pauses at"', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    const page = await openWithoutTerminal(w, run.url);
    await expect(pausesAt(page)).toBeVisible();
    const noted = (await pausesAt(page).textContent()) ?? '';

    const withTerminal = await w.context.newPage();
    await withTerminal.goto(run.url);
    await connectTerminal(withTerminal);
    await page.waitForTimeout(3_000);
    await expect(pausesAt(page)).toHaveText(noted);
    await withTerminal.close();
    await page.waitForTimeout(3_000);
    await expect(pausesAt(page)).toHaveText(noted);
    await page.close();
  });

  test('TC-9.2: a visible tab with a terminal does not move "Pauses at", and the run pauses then', async () => {
    const run = await waitingWithTerminal();
    const deadline = await deadlineOf(w.page, run.runId);
    await expect(pausesAt(w.page)).toBeVisible();
    const noted = (await pausesAt(w.page).textContent()) ?? '';
    while (Date.now() < deadline - 3_000) {
      await expect(pausesAt(w.page)).toHaveText(noted);
      await w.page.waitForTimeout(2_000);
    }
    await expect(status(w.page, 'Paused')).toBeVisible({ timeout: 20_000 });
  });

  test('TC-9.3: terminal output with no agent work does not move "Pauses at"', async () => {
    const run = await waitingWithTerminal();
    await expect(pausesAt(w.page)).toBeVisible();
    const noted = (await pausesAt(w.page).textContent()) ?? '';
    await appendFile(`${FAKE_STATE_DIR}/kube/run-${run.runId}/pane`, 'late-output-marker\r\n');
    await expect(terminal(w.page)).toContainText('late-output-marker');
    await w.page.waitForTimeout(3_000);
    await expect(pausesAt(w.page)).toHaveText(noted);
  });

  test('TC-11.1: a ticket reply that keeps the agent working removes the countdown', async () => {
    const run = await startRun(w, '--fake-long-turn');
    await endFirstTurn(w.page, run.runId);
    await w.page.goto(run.url);
    await expect(timer(w.page)).toBeVisible();
    const earlier = await deadlineOf(w.page, run.runId);

    const reply = await commentOn(w.page, w.projectId, run.ticket, '/reply continue');
    expect(reply.outcome).toBe('reply_delivered');
    await expect(status(w.page, 'Running')).toBeVisible({ timeout: 60_000 });
    await expect(timer(w.page)).toHaveCount(0);
    await passTime(earlier);
    await expect(status(w.page, 'Running')).toBeVisible();
    await expect(status(w.page, 'Paused')).toHaveCount(0);
  });

  test('TC-11.2: an agent that goes back to work by itself removes the countdown', async () => {
    const run = await waitingWithTerminal();
    await expect(timer(w.page)).toBeVisible();
    const earlier = await deadlineOf(w.page, run.runId);

    await agentWorks(run.runId);
    await expect(status(w.page, 'Running')).toBeVisible({ timeout: 30_000 });
    await expect(timer(w.page)).toHaveCount(0);
    await passTime(earlier);
    await expect(status(w.page, 'Running')).toBeVisible();
    await expect(status(w.page, 'Paused')).toHaveCount(0);
  });

  test('TC-13.1: "Keep session" moves the pause one idle time from the press', async () => {
    const run = await waitingWithTerminal();
    const earlier = await deadlineOf(w.page, run.runId);
    await waitCountdownAtMost(w.page, 20);
    const before = (await pausesAt(w.page).textContent()) ?? '';

    const pressedAt = Date.now();
    await keep(w.page).click();
    await waitCountdownAtLeast(w.page, 50);
    await expect(pausesAt(w.page)).not.toHaveText(before);
    const [hours, minutes, seconds] = ((await pausesAt(w.page).textContent()) ?? '')
      .replace('Pauses at ', '')
      .split(':')
      .map(Number);
    const pressed = await w.page.evaluate((ms) => {
      const d = new Date(ms);
      return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
    }, pressedAt);
    const shown = (hours ?? 0) * 3600 + (minutes ?? 0) * 60 + (seconds ?? 0);
    const afterPress = (shown - pressed + 86_400) % 86_400;
    expect(afterPress).toBeGreaterThanOrEqual(58);
    expect(afterPress).toBeLessThanOrEqual(65);

    await passTime(earlier);
    await expect(status(w.page, 'Needs you')).toBeVisible();
  });

  /** A waiting run, already kept twice in a row, with its page and terminal open. */
  async function keptTwice(): Promise<Started> {
    const run = await waitingWithTerminal();
    await keepByApi(w.page, run.runId);
    await keepByApi(w.page, run.runId);
    await expect(keep(w.page)).toBeDisabled({ timeout: 30_000 });
    return run;
  }

  async function expectKeepAvailable(): Promise<void> {
    await expect(timer(w.page)).toBeVisible({ timeout: 30_000 });
    await expect(keep(w.page)).toBeEnabled({ timeout: 30_000 });
    await expect(w.page.getByText(USED_UP)).toHaveCount(0);
  }

  test('TC-15.1: typing makes "Keep session" available again', async () => {
    const run = await keptTwice();
    await typeCharacter(w.page, run.runId, 'k');
    await expectKeepAvailable();
  });

  test('TC-15.2: a ticket reply makes "Keep session" available again', async () => {
    const run = await keptTwice();
    const asked = await questionsAsked(w.page, run.runId);
    const reply = await commentOn(w.page, w.projectId, run.ticket, '/reply continue');
    expect(reply.outcome).toBe('reply_delivered');
    await expect.poll(() => questionsAsked(w.page, run.runId), { timeout: 90_000 }).toBeGreaterThan(asked);
    await waitForStatus(w.page, run.runId, 'idle');
    await expectKeepAvailable();
  });

  test('TC-15.3: the agent working again makes "Keep session" available again', async () => {
    const run = await keptTwice();
    await agentWorks(run.runId);
    await waitForStatus(w.page, run.runId, 'running', 30_000);
    await agentAsks(run.runId);
    await waitForStatus(w.page, run.runId, 'idle', 30_000);
    await expectKeepAvailable();
  });
});

test.describe('idle time 90 seconds', () => {
  let w: World;

  test.beforeAll(async ({ browser }) => {
    w = await openWorld(browser, 90);
  });
  test.afterAll(async () => {
    if (w) await endLiveRuns(w.page);
    await w?.context.close();
  });

  test('TC-12.3: the countdown appears in the last minute and counts down', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await w.page.goto(run.url);
    await expect(status(w.page, 'Needs you')).toBeVisible();
    await expect(timer(w.page)).toHaveCount(0);

    await expect(w.page.getByText(/This run pauses in \d:\d\d/)).toBeVisible({ timeout: 45_000 });
    await expect(keep(w.page)).toBeVisible();
    const first = (await countdownSeconds(w.page)) ?? 0;
    expect(first).toBeLessThanOrEqual(60);
    await waitCountdownAtMost(w.page, first - 3);
  });
});

test.describe('idle time 300 seconds', () => {
  let w: World;

  test.beforeAll(async ({ browser }) => {
    w = await openWorld(browser, 300);
  });
  test.afterEach(async () => {
    await endLiveRuns(w.page);
  });
  test.afterAll(async () => {
    await w?.context.close();
  });

  test('TC-4.2: a waiting run is not paused before its idle time', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    const tab = await openWithoutTerminal(w, run.url);
    await tab.waitForTimeout(45_000);
    await expect(status(tab, 'Needs you')).toBeVisible();
    await expect(status(tab, 'Paused')).toHaveCount(0);
    await tab.close();
  });

  test('TC-20.1: a ticket reply is delivered with a terminal open and nothing typed', async () => {
    const run = await startRun(w, '--fake-long-turn');
    await endFirstTurn(w.page, run.runId);
    await w.page.goto(run.url);
    await connectTerminal(w.page);

    const reply = await commentOn(w.page, w.projectId, run.ticket, '/reply use option A');
    expect(reply.outcome).toBe('reply_delivered');
    await expect(status(w.page, 'Running')).toBeVisible({ timeout: 90_000 });
    await expect(terminal(w.page)).toContainText('use option A', { timeout: 30_000 });
  });

  test('TC-20.2: typing before the agent started waiting does not block a reply', async () => {
    const run = await startRun(w, '--fake-long-turn');
    await waitForStatus(w.page, run.runId, 'running');
    await w.page.goto(run.url);
    await connectTerminal(w.page);
    await typeCharacter(w.page, run.runId, 'z');
    await w.page.waitForTimeout(2_000);
    await endFirstTurn(w.page, run.runId);

    const reply = await commentOn(w.page, w.projectId, run.ticket, '/reply use option A');
    expect(reply.outcome).toBe('reply_delivered');
    await expect(status(w.page, 'Running')).toBeVisible({ timeout: 90_000 });
    await expect(terminal(w.page)).toContainText('use option A', { timeout: 30_000 });
  });

  test('TC-21.1: a reply does not reach a live run that was typed into', async () => {
    const run = await startRun(w);
    await waitForStatus(w.page, run.runId, 'idle');
    await w.page.goto(run.url);
    await connectTerminal(w.page);
    await typeCharacter(w.page, run.runId, 'z');
    await w.page.waitForTimeout(2_000);

    const reply = await commentOn(w.page, w.projectId, run.ticket, '/reply use option A');
    expect(reply.outcome).not.toBe('reply_delivered');
    await w.page.waitForTimeout(10_000);
    await expect(status(w.page, 'Needs you')).toBeVisible();
    expect(await podInput(run.runId)).not.toContain('use option A');
    await typeCharacter(w.page, run.runId, 'q');
  });
});

test.describe('who can keep a session or change the settings', () => {
  let cast: Cast;

  test.beforeAll(async ({ browser }) => {
    test.setTimeout(480_000);
    cast = await buildCast(browser);
    await setIdle(cast.o.api, cast.p1, 30);
    await setIdle(cast.o.api, cast.p2, 30);
  });
  test.afterAll(async () => {
    if (cast) await disposeCast(cast);
  });

  /** A waiting run of `owner`, started by their `/rbac-run` comment on a new ticket. */
  async function castRun(owner: Actor, projectId: string, repoPath: string): Promise<{ runId: string; url: string }> {
    const ticketNumber = randomInt(100_000, 1_000_000_000);
    await ok(
      await owner.api.post('/dev/fake/tickets', {
        data: { repoPath, number: ticketNumber, kind: 'pr', title: `idle ${owner.handle}` },
      }),
      201,
      'fake ticket',
    );
    const comment = await postFakeComment(owner.api, {
      side: 'code',
      repoPath,
      ticketRef: String(ticketNumber),
      projectId,
      authorId: providerUserOf(owner).providerUserId,
      authorHandle: owner.handle,
      body: '/rbac-run',
    });
    expect(comment.runId, `comment outcome ${comment.outcome}`).toBeTruthy();
    const runId = comment.runId ?? '';
    await waitForStatus({ request: owner.api }, runId, 'idle', 90_000);
    const run = await runOf({ request: owner.api }, runId);
    return { runId, url: `/o/${cast.slug}/p/${projectId}/runs/${run.number}` };
  }

  for (const [id, who, title] of [
    ['TC-16.1', 'b', 'a member on their own run'],
    ['TC-16.2', 'a', 'a project admin on a member’s run'],
    ['TC-16.3', 'o', 'an org owner on a member’s run'],
  ] as const) {
    test(`${id}: ${title} can Keep session`, async () => {
      const run = await castRun(cast.b, cast.p1, REPO_P1);
      const { page } = cast[who];
      await page.goto(run.url);
      await expect(keep(page)).toBeVisible();
      await pressKeep(page);
    });
  }

  for (const [id, who, title] of [
    ['TC-17.2', 'v', 'a viewer'],
    ['TC-17.3', 'c', 'another member of the project'],
  ] as const) {
    test(`${id}: ${title} sees the countdown without the button and the request answers 403`, async () => {
      const run = await castRun(cast.b, cast.p1, REPO_P1);
      const { page, api } = cast[who];
      await page.goto(run.url);
      await expect(timer(page)).toBeVisible();
      await expect(keep(page)).toHaveCount(0);
      const deadline = await deadlineOf({ request: cast.b.api }, run.runId);

      const res = await api.post(`/api/runs/${run.runId}/session-extensions`);
      expect(res.status(), await res.text()).toBe(403);
      expect(await deadlineOf({ request: cast.b.api }, run.runId)).toBe(deadline);
    });
  }

  for (const [id, who, title] of [
    ['TC-18.1', 'b', 'a project member'],
    ['TC-18.2', 'v', 'a viewer'],
  ] as const) {
    test(`${id}: ${title} cannot change the idle time, Auto requeue or the kept count`, async () => {
      const { page, api } = cast[who];
      const before = await projectOf(cast.o.api, cast.p1);
      // They hold no `agent:read` (ADR-0104), so the Limits address is the not-allowed page with none of the controls.
      await page.goto(limitsUrl(cast.slug, cast.p1));
      await expect(page.getByRole('heading', { name: "You don't have access" })).toBeVisible({ timeout: 30_000 });
      await expect(idleField(page)).toHaveCount(0);
      await expect(requeueBox(page)).toHaveCount(0);
      await expect(keptField(page)).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Save limits' })).toHaveCount(0);

      const res = await api.patch(`/api/projects/${cast.p1}`, {
        data: { idleEndSeconds: 60, autoRequeue: true, keptDoneSessionsMax: 1 },
      });
      const body = await res.text();
      expect(res.status(), body).toBe(403);
      expect(body).toMatch(/not allowed for your role here/i);
      const after = await projectOf(cast.o.api, cast.p1);
      expect(after.idleEndSeconds).toBe(before.idleEndSeconds);
      expect(after.autoRequeue).toBe(before.autoRequeue);
      expect(after.keptDoneSessionsMax).toBe(before.keptDoneSessionsMax);
    });
  }

  /** `who` addresses the run and the settings of `projectId`: not found everywhere, and nothing changes. */
  async function expectNotFound(who: Page, projectId: string, run: { runId: string; url: string }): Promise<void> {
    const before = await projectOf(cast.o.api, projectId);
    const deadline = await deadlineOf({ request: cast.o.api }, run.runId);
    const extend = await who.request.post(`/api/runs/${run.runId}/session-extensions`);
    expect(extend.status(), await extend.text()).toBe(404);
    const patch = await who.request.patch(`/api/projects/${projectId}`, {
      data: { idleEndSeconds: 60, autoRequeue: true, keptDoneSessionsMax: 1 },
    });
    expect(patch.status(), await patch.text()).toBe(404);
    expect(await deadlineOf({ request: cast.o.api }, run.runId)).toBe(deadline);
    const after = await projectOf(cast.o.api, projectId);
    expect(after.idleEndSeconds).toBe(before.idleEndSeconds);
    expect(after.autoRequeue).toBe(before.autoRequeue);
    expect(after.keptDoneSessionsMax).toBe(before.keptDoneSessionsMax);

    await who.goto(run.url);
    await expect(who.getByRole('heading', { name: 'Page not found' })).toBeVisible({ timeout: 30_000 });
  }

  test('TC-19.1: an owner of another org gets not found for the run and the settings', async ({ browser }) => {
    // Signed in before the run starts, so the run is still waiting when they address it.
    const other = await newPluginOrg(browser, cast.pa);
    try {
      const run = await castRun(cast.b, cast.p1, REPO_P1);
      await expectNotFound(other.page, cast.p1, run);
    } finally {
      await other.close();
    }
  });

  test('TC-19.2: an admin of P1 only gets not found for a run and the settings of P2', async () => {
    const run = await castRun(cast.b, cast.p2, REPO_P2);
    await expectNotFound(cast.a.page, cast.p2, run);
  });
});
